import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { centsToNumber, csvCell, toCsv } from '@shared/csv'
import { IPC } from '@shared/ipc'
import type { Result } from '@shared/result'
import type { CompleteSaleInput } from '@shared/schemas'
import type { AuditPage, SalesReportDto } from '@shared/types'
import { allHandlers } from '../../electron/ipc'
import { createInvoker, type IpcDeps, type Logger } from '../../electron/ipc/handler'
import { startOfLocalDayUtc } from '../../electron/lib/time'
import { AppError } from '../../electron/services/errors'
import { refundCosts } from '../../electron/services/report.service'
import { SessionManager } from '../../electron/session'
import { createTestApp, SUPERADMIN, type TestApp, unitId } from '../helpers/test-app'

async function codeOf(fn: () => unknown): Promise<string> {
  try {
    await fn()
    return 'OK'
  } catch (e) {
    if (e instanceof AppError) return e.code
    if (e && typeof e === 'object' && 'issues' in e) return 'ZOD'
    throw e
  }
}

describe('startOfLocalDayUtc (RNF-008)', () => {
  it('México sin horario de verano y una zona con cambio de horario', () => {
    expect(startOfLocalDayUtc('2026-12-10', 'America/Mexico_City')).toBe('2026-12-10T06:00:00.000Z')
    expect(startOfLocalDayUtc('2026-07-01', 'America/Mexico_City')).toBe('2026-07-01T06:00:00.000Z')
    expect(startOfLocalDayUtc('2026-01-15', 'America/New_York')).toBe('2026-01-15T05:00:00.000Z')
    expect(startOfLocalDayUtc('2026-07-01', 'America/New_York')).toBe('2026-07-01T04:00:00.000Z')
    expect(startOfLocalDayUtc('2026-03-08', 'America/New_York')).toBe('2026-03-08T05:00:00.000Z')
    expect(startOfLocalDayUtc('2026-06-01', 'UTC')).toBe('2026-06-01T00:00:00.000Z')
  })
})

describe('CSV para Excel', () => {
  it('BOM, CRLF, comillas, saltos de línea y fórmulas neutralizadas', () => {
    const csv = toCsv(['Producto', 'Importe', 'Activo'], [
      ['Jabón "Zote", barra', 125.5, true],
      ['=HYPERLINK("x")', null, false],
      ['línea\nnueva', -3, undefined]
    ])
    expect(csv.startsWith('\uFEFF')).toBe(true)
    expect(csv.slice(1).split('\r\n')).toEqual([
      'Producto,Importe,Activo',
      '"Jabón ""Zote"", barra",125.5,Sí',
      `"'=HYPERLINK(""x"")",,No`,
      '"línea\nnueva",-3,',
      ''
    ])
    expect(csvCell(Number.NaN)).toBe('')
    expect(csvCell('+52 55')).toBe("'+52 55")
    expect(centsToNumber(12550)).toBe(125.5)
  })
})

describe('refundCosts', () => {
  it('reingreso valuado al costo del lote; la merma no regresa costo', () => {
    const r = refundCosts([
      { refundId: 1, productId: 7, batchId: 10, type: 'refund', qtyDelta: 500, unitCost: 12000, factor: 1000 },
      { refundId: 1, productId: 7, batchId: 11, type: 'refund', qtyDelta: 300, unitCost: 13000, factor: 1000 },
      { refundId: 1, productId: 7, batchId: 11, type: 'waste', qtyDelta: -300, unitCost: 13000, factor: 1000 },
      { refundId: 2, productId: 8, batchId: 12, type: 'refund', qtyDelta: 2, unitCost: 1500, factor: 1 }
    ])
    expect(r.restockedByRefund).toEqual(new Map([[1, 6000], [2, 3000]]))
    expect(r.restockedByProduct).toEqual(new Map([[7, 6000], [8, 3000]]))
    expect(r.waste).toBe(3900)
  })
})

describe('reportes de ventas y utilidad (RF-012, CA-014)', () => {
  let app: TestApp
  let adminId: number
  let sellerId: number
  let jamonId: number
  let jabonId: number
  let saleA: { id: number; lines: Array<{ id: number; productId: number }> }

  const sale = (lines: CompleteSaleInput['lines'], cashReceived: number) => ({ lines, payments: { cashReceived, transfers: [] } })

  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    sellerId = await app.createUser('seller', 'vende1')
    jamonId = app.services.products.create(adminId, { name: 'Jamón de pavo', unitId: unitId(app, 'kg'), salePrice: 18000, isPerishable: true }).id
    jabonId = app.services.products.create(adminId, { name: 'Jabón de barra', unitId: unitId(app, 'pza'), salePrice: 2500 }).id
    app.services.inventory.receive(adminId, {
      items: [
        { productId: jamonId, qty: 1000, unitCost: 12000, expiresAt: '2026-12-20' },
        { productId: jamonId, qty: 2000, unitCost: 13000, expiresAt: '2026-12-18' },
        { productId: jabonId, qty: 10, unitCost: 1500 }
      ]
    })
    app.services.cash.open(adminId, { openingAmount: 10000 })

    // 9 dic, 12:00 en México: $500 con costo real $350.
    saleA = (
      await app.services.sales.complete(
        sellerId,
        sale(
          [
            { productId: jamonId, qty: 2500 },
            { productId: jabonId, qty: 2 }
          ],
          50000
        )
      )
    ).sale
    // 9 dic, 23:30 en México (ya es 10 dic en UTC): cuenta en el día 9.
    app.clock.set('2026-12-10T05:30:00.000Z')
    await app.services.sales.complete(adminId, sale([{ productId: jabonId, qty: 1 }], 2500))
    // 10 dic: una venta cancelada y dos devoluciones de la venta A.
    app.clock.set('2026-12-10T18:00:00.000Z')
    const c = (await app.services.sales.complete(adminId, sale([{ productId: jabonId, qty: 1 }], 2500))).sale
    await app.services.refunds.cancel(adminId, { saleId: c.id, reason: 'Error de captura' })
    const jabonLine = saleA.lines.find((l) => l.productId === jabonId)!
    const jamonLine = saleA.lines.find((l) => l.productId === jamonId)!
    await app.services.refunds.refund(adminId, {
      saleId: saleA.id,
      lines: [{ saleDetailId: jabonLine.id, qty: 1, restock: true }],
      method: 'cash',
      reason: 'Sobró'
    })
    await app.services.refunds.refund(adminId, {
      saleId: saleA.id,
      lines: [{ saleDetailId: jamonLine.id, qty: 500, restock: false }],
      method: 'transfer',
      reason: 'Echado a perder'
    })
  })
  afterEach(() => app.close())

  it('global: totales, utilidad real, días en hora local, cajeros, productos y pagos', () => {
    const r = app.services.reports.sales(adminId, { from: '2026-12-09', to: '2026-12-10' })
    expect(r.timezone).toBe('America/Mexico_City')
    expect(r.userId).toBeNull()
    expect(r.totals).toEqual({
      salesCount: 2,
      gross: 52500,
      discounts: 0,
      refunds: 11500,
      net: 41000,
      cost: 35000,
      profit: 6000,
      cancelledCount: 1,
      cancelledTotal: 2500,
      wasteCost: 6000
    })
    expect(r.byDay).toEqual([
      { day: '2026-12-09', salesCount: 2, gross: 52500, discounts: 0, refunds: 0, net: 52500, cost: 36500, profit: 16000 },
      { day: '2026-12-10', salesCount: 0, gross: 0, discounts: 0, refunds: 11500, net: -11500, cost: -1500, profit: -10000 }
    ])
    expect(r.byCashier.map((c) => [c.userId, c.net, c.cost, c.profit])).toEqual([
      [sellerId, 38500, 33500, 5000],
      [adminId, 2500, 1500, 1000]
    ])
    expect(r.topProducts.map((p) => [p.productName, p.qty, p.net, p.cost, p.profit])).toEqual([
      ['Jamón de pavo', 2000, 36000, 32000, 4000],
      ['Jabón de barra', 2, 5000, 3000, 2000]
    ])
    expect(r.byPayment).toEqual([
      { method: 'cash', confirmed: 52500, pending: 0, refunds: 2500 },
      { method: 'transfer', confirmed: 0, pending: 0, refunds: 9000 }
    ])
    expect(r.registers).toHaveLength(1)
    expect(r.registers[0]).toMatchObject({ closedAt: null, difference: null })
  })

  it('corte por día local: la venta de las 23:30 cuenta el día 9, no el 10', () => {
    expect(app.services.reports.sales(adminId, { from: '2026-12-09', to: '2026-12-09' }).totals.salesCount).toBe(2)
    const d10 = app.services.reports.sales(adminId, { from: '2026-12-10', to: '2026-12-10' })
    expect(d10.totals).toMatchObject({ salesCount: 0, refunds: 11500, cancelledCount: 1 })
    expect(d10.registers).toEqual([])
  })

  it('reports.own: el vendedor solo ve lo suyo y no puede pedir a otro cajero', async () => {
    const own = app.services.reports.sales(sellerId, { from: '2026-12-09', to: '2026-12-10', topProducts: 1 })
    expect(own.userId).toBe(sellerId)
    expect(own.userName).toBeTruthy()
    expect(own.totals).toMatchObject({ salesCount: 1, gross: 50000, refunds: 11500, net: 38500, cost: 33500, profit: 5000, cancelledCount: 0 })
    expect(own.topProducts).toHaveLength(1)
    expect(own.registers).toEqual([])
    expect(await codeOf(() => app.services.reports.sales(sellerId, { from: '2026-12-09', to: '2026-12-10', userId: adminId }))).toBe('FORBIDDEN')
    // Filtro por cajero con reports.global.
    expect(app.services.reports.sales(adminId, { from: '2026-12-09', to: '2026-12-10', userId: adminId }).totals.gross).toBe(2500)
  })

  it('validación del periodo y permisos', async () => {
    expect(await codeOf(() => app.services.reports.sales(adminId, { from: '2026-12-10', to: '2026-12-09' }))).toBe('ZOD')
    expect(await codeOf(() => app.services.reports.sales(adminId, { from: '2025-01-01', to: '2026-12-09' }))).toBe('ZOD')
    expect(await codeOf(() => app.services.reports.sales(adminId, { from: '2026-02-30', to: '2026-03-01' }))).toBe('ZOD')
    const noReports = await app.createUser('seller', 'sinreportes')
    app.services.users.setRolePermissions(app.superadminId, { roleKey: 'seller', permissionKeys: ['sales.create'] })
    expect(await codeOf(() => app.services.reports.sales(noReports, { from: '2026-12-09', to: '2026-12-10' }))).toBe('FORBIDDEN')
  })
})

describe('visor de auditoría (RF-013, CA-017)', () => {
  let app: TestApp
  let adminId: number
  let sellerId: number

  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    sellerId = await app.createUser('seller', 'vende1')
    const product = app.services.products.create(adminId, { name: 'Pan', unitId: unitId(app, 'pza'), salePrice: 500 })
    app.services.inventory.receive(adminId, { items: [{ productId: product.id, qty: 10, unitCost: 300 }] })
    app.services.cash.open(adminId, { openingAmount: 0 })
    const s = await app.services.sales.complete(sellerId, { lines: [{ productId: product.id, qty: 1 }], payments: { cashReceived: 500, transfers: [] } })
    app.clock.advanceDays(1)
    await app.services.refunds.cancel(sellerId, {
      saleId: s.sale.id,
      reason: 'Prueba',
      authorization: { username: 'gerente', password: 'Temporal123' }
    })
  })
  afterEach(() => app.close())

  it('solo con audit.view; lista con usuario, autorizador y datos', async () => {
    expect(await codeOf(() => app.services.auditView.list(adminId, {}))).toBe('FORBIDDEN')
    expect(await codeOf(() => app.services.auditView.filterOptions(sellerId))).toBe('FORBIDDEN')
    const page = app.services.auditView.list(app.superadminId, {})
    expect(page.total).toBeGreaterThan(5)
    const cancel = page.items.find((i) => i.action === 'sale.cancelled')!
    expect(cancel).toMatchObject({ module: 'sales', entity: 'sales', reason: 'Prueba', userName: 'Usuario seller 2', authorizedByName: 'Usuario admin 1' })
    expect(cancel.newData).toMatchObject({ status: 'cancelled' })
    // Más reciente primero.
    expect(page.items[0]!.id).toBeGreaterThan(page.items.at(-1)!.id)
    const options = app.services.auditView.filterOptions(app.superadminId)
    expect(options.modules).toEqual(expect.arrayContaining(['sales', 'cash', 'inventory']))
    expect(options.users.length).toBe(3)
  })

  it('filtros: fechas locales, usuario (también como autorizador), módulo, acción con comodines, registro y paginado', () => {
    const list = (q: object) => app.services.auditView.list(app.superadminId, q)
    expect(list({ from: '2026-12-10', to: '2026-12-10' }).items.map((i) => i.action)).toEqual(['sale.cancelled'])
    expect(list({ to: '2026-12-09' }).items.some((i) => i.action === 'sale.cancelled')).toBe(false)
    expect(list({ userId: adminId, action: 'cancel' }).total).toBe(1)
    expect(list({ module: 'cash' }).items.every((i) => i.module === 'cash')).toBe(true)
    expect(list({ action: 'sale_' }).total).toBe(0)
    expect(list({ action: 'sale.' }).total).toBe(2)
    const sale = list({ action: 'sale.completed' }).items[0]!
    expect(list({ entity: 'sales', entityId: sale.entityId }).total).toBe(2)
    const all = list({}).total
    const p1 = list({ limit: 2 })
    const p2 = list({ limit: 2, offset: 2 })
    expect(p1.total).toBe(all)
    expect(p1.items).toHaveLength(2)
    expect(p2.items[0]!.id).toBeLessThan(p1.items[1]!.id)
  })

  it('exportación: permisos por reporte y registro en auditoría', async () => {
    expect(await codeOf(() => app.services.auditView.authorizeExport(sellerId, { suggestedName: 'a.csv', content: 'x', report: 'audit' }))).toBe('FORBIDDEN')
    expect(await codeOf(() => app.services.auditView.authorizeExport(sellerId, { suggestedName: 'a.csv', content: 'x', report: 'otro' }))).toBe('FORBIDDEN')
    expect(await codeOf(() => app.services.auditView.authorizeExport(sellerId, { suggestedName: '../a.csv', content: 'x', report: 'sales' }))).toBe('ZOD')
    expect(app.services.auditView.authorizeExport(sellerId, { suggestedName: 'ventas.csv', content: 'x', report: 'sales' }).report).toBe('sales')
  })
})

describe('canales IPC de reportes y auditoría', () => {
  let app: TestApp
  beforeEach(async () => {
    app = await createTestApp()
  })
  afterEach(() => app.close())

  it('reporte, auditoría, filtros y guardar CSV (guardado y cancelado)', async () => {
    const errors: string[] = []
    const logger: Logger = { info: () => {}, error: (m) => errors.push(m) }
    const saved: Array<{ name: string; content: string }> = []
    let cancel = false
    const deps: IpcDeps = {
      services: app.services,
      session: new SessionManager(app.clock, () => 30),
      logger,
      system: {
        pickBackupFile: async () => null,
        restartAfterRestore: () => {},
        saveTextFile: async (name, content) => {
          if (cancel) return null
          saved.push({ name, content })
          return `C:\\Users\\x\\Documents\\${name}`
        }
      }
    }
    const invoke = createInvoker(deps)
    const handlers = new Map(allHandlers(deps).map((d) => [d.channel, invoke(d)]))
    const call = async <T,>(channel: string, input?: unknown) => (await handlers.get(channel)!(input)) as Result<T>
    const ok = async <T,>(channel: string, input?: unknown): Promise<T> => {
      const r = await call<T>(channel, input)
      if (!r.ok) throw new Error(`${channel}: ${r.code} ${r.message}`)
      return r.data
    }
    await ok(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    expect((await ok<SalesReportDto>(IPC.reports.sales, { from: '2026-12-01', to: '2026-12-09' })).totals.salesCount).toBe(0)
    expect((await ok<AuditPage>(IPC.audit.list, {})).total).toBeGreaterThan(0)
    expect(await ok(IPC.audit.filters)).toMatchObject({ users: [expect.anything()] })
    const csv = toCsv(['a'], [[1]])
    expect(await ok(IPC.reports.saveCsv, { suggestedName: 'ventas.csv', content: csv, report: 'sales' })).toBe('C:\\Users\\x\\Documents\\ventas.csv')
    expect(saved).toEqual([{ name: 'ventas.csv', content: csv }])
    cancel = true
    expect(await ok(IPC.reports.saveCsv, { suggestedName: 'ventas.csv', content: csv, report: 'sales' })).toBeNull()
    const exports = (await ok<AuditPage>(IPC.audit.list, { action: 'report.exported' })).items
    expect(exports).toHaveLength(1)
    expect(exports[0]!.newData).toMatchObject({ report: 'sales', file: 'ventas.csv' })
    // Sin acciones de sistema no se puede guardar.
    const bare = createInvoker({ ...deps, system: undefined })
    const save = allHandlers({ ...deps, system: undefined }).find((h) => h.channel === IPC.reports.saveCsv)!
    expect(await bare(save)({ suggestedName: 'a.csv', content: 'x', report: 'sales' })).toMatchObject({ ok: false, code: 'CONFLICT' })
    expect(errors).toEqual([])
  })
})

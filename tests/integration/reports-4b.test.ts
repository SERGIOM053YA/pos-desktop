import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ExcelJS from 'exceljs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { IPC } from '@shared/ipc'
import { averageCents, bigDivRoundHalfUp, sumCents } from '@shared/money'
import type { Result } from '@shared/result'
import type { CompleteSaleInput } from '@shared/schemas'
import type { AuditPage, InventoryReportDto, SalesDetailDto } from '@shared/types'
import { allHandlers } from '../../electron/ipc'
import { createInvoker, type IpcDeps, type SaveExcelOptions } from '../../electron/ipc/handler'
import { AppError } from '../../electron/services/errors'
import { writeExportFile } from '../../electron/services/export-file'
import { SessionManager } from '../../electron/session'
import { makeTempDir, removeTempDir } from '../helpers/temp-dir'
import { createTestApp, DEFAULT_PASSWORD, SUPERADMIN, type TestApp, unitId } from '../helpers/test-app'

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

const cash = (lines: CompleteSaleInput['lines'], cashReceived: number, extra: Partial<CompleteSaleInput> = {}): CompleteSaleInput => ({
  lines,
  payments: { cashReceived, transfers: [] },
  ...extra
})

describe('dinero exacto del Bloque 4B', () => {
  it('ticket promedio half-up en BigInt y sumas exactas cerca de Number.MAX_SAFE_INTEGER', () => {
    expect(averageCents(2001, 2)).toBe(1001)
    expect(averageCents(3001, 3)).toBe(1000)
    expect(averageCents(5, 0)).toBe(0)
    // 9007199254740991 / 3 = 3002399751580330.33… → 3002399751580330 exacto (en float se perdería la unidad).
    expect(averageCents(Number.MAX_SAFE_INTEGER, 3)).toBe(3002399751580330)
    expect(averageCents(Number.MAX_SAFE_INTEGER - 1, 4)).toBe(2251799813685248)
    expect(sumCents([Number.MAX_SAFE_INTEGER - 10, 10])).toBe(Number.MAX_SAFE_INTEGER)
    expect(() => sumCents([Number.MAX_SAFE_INTEGER, 1])).toThrow(/fuera de rango/)
    expect(() => sumCents([0.5])).toThrow(/entero seguro/)
    // Σ qty × costo más allá de 2^53 se divide sin pérdida: (2^60 + 500) / 1000 → half-up.
    expect(bigDivRoundHalfUp(1000n * 123_456_789_012n + 500n, 1000)).toBe(123_456_789_013)
    expect(bigDivRoundHalfUp(-1500n, 1000)).toBe(-2)
    expect(() => bigDivRoundHalfUp(2n ** 70n, 1)).toThrow(/fuera de rango/)
    expect(() => bigDivRoundHalfUp(1n, 0)).toThrow()
  })
})

describe('Bloque 4B · ventas con detalle, vendedores y cortes', () => {
  let app: TestApp
  let adminId: number
  let sellerId: number
  let seller2Id: number
  let jamonId: number
  let jabonId: number

  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    sellerId = await app.createUser('seller', 'vende1')
    seller2Id = await app.createUser('seller', 'vende2')
    jamonId = app.services.products.create(adminId, { name: 'Jamón de pavo', unitId: unitId(app, 'kg'), salePrice: 18000, isPerishable: true }).id
    jabonId = app.services.products.create(adminId, { name: '=HYPERLINK("http://x")', unitId: unitId(app, 'pza'), salePrice: 1001 }).id
    app.services.inventory.receive(adminId, {
      items: [
        { productId: jamonId, qty: 5000, unitCost: 12000, expiresAt: '2026-12-30' },
        { productId: jabonId, qty: 50, unitCost: 600 }
      ]
    })
    app.services.cash.open(adminId, { openingAmount: 10000 })
    // 9 dic 12:00 México. Vendedor 1: 2 tickets de $10.01 y $10.00 (efectivo).
    await app.services.sales.complete(sellerId, cash([{ productId: jabonId, qty: 1 }], 1001))
    await app.services.sales.complete(sellerId, cash([{ productId: jabonId, qty: 1, discount: { kind: 'amount', value: 1 } }], 1000))
    // Vendedor 2: 23:30 del 9 dic en México (ya 10 dic en UTC): debe contar el día 9.
    app.clock.set('2026-12-10T05:30:00.000Z')
    await app.services.sales.complete(seller2Id, cash([{ productId: jamonId, qty: 250 }], 4500))
    // Admin, 10 dic: venta mixta con descuento global prorrateado, luego cancelada otra.
    app.clock.set('2026-12-10T18:00:00.000Z')
    await app.services.sales.complete(adminId, {
      lines: [
        { productId: jamonId, qty: 500 },
        { productId: jabonId, qty: 2 }
      ],
      saleDiscount: { kind: 'amount', value: 1000 },
      payments: { cashReceived: 5000, transfers: [{ amount: 5002, reference: 'SPEI-1', confirmNow: true }] }
    })
    const c = (await app.services.sales.complete(adminId, cash([{ productId: jabonId, qty: 1 }], 1001))).sale
    await app.services.refunds.cancel(adminId, { saleId: c.id, reason: 'Error de captura' })
  })
  afterEach(() => app.close())

  it('global: tickets con líneas, pagos, descuento prorrateado y totales sin cancelados', () => {
    const r = app.services.reports.salesDetail(adminId, { from: '2026-12-09', to: '2026-12-10' })
    expect(r.userId).toBeNull()
    expect(r.tickets.map((t) => [t.userId, t.status, t.total])).toEqual([
      [sellerId, 'completed', 1001],
      [sellerId, 'completed', 1000],
      [seller2Id, 'completed', 4500],
      [adminId, 'completed', 10002],
      [adminId, 'cancelled', 1001]
    ])
    const mixed = r.tickets[3]!
    expect(mixed.methods).toEqual(['cash', 'transfer'])
    expect([mixed.cashPaid, mixed.transferPaid]).toEqual([5000, 5002])
    expect(mixed.subtotal).toBe(11002)
    expect(mixed.discountTotal).toBe(1000)
    expect(mixed.lines).toHaveLength(2)
    // El descuento global se reparte entre las líneas y cuadra al centavo.
    expect(sumCents(mixed.lines.map((l) => l.discount))).toBe(1000)
    expect(sumCents(mixed.lines.map((l) => l.lineTotal))).toBe(mixed.total)
    expect(mixed.lines.find((l) => l.productId === jamonId)).toMatchObject({ qty: 500, factor: 1000, baseUnit: 'g', unitPrice: 18000 })
    expect(r.tickets[1]!.lines[0]).toMatchObject({ discount: 1, lineTotal: 1000, unitPrice: 1001 })
    expect(r.totals).toEqual({
      ticketCount: 4,
      lineCount: 5,
      subtotal: 17504,
      discounts: 1001,
      total: 16503,
      refunded: 0,
      net: 16503,
      cancelledCount: 1,
      cancelledTotal: 1001
    })
    // Filtro por estado y por cajero.
    expect(app.services.reports.salesDetail(adminId, { from: '2026-12-09', to: '2026-12-10', status: 'cancelled' }).tickets).toHaveLength(1)
    expect(app.services.reports.salesDetail(adminId, { from: '2026-12-09', to: '2026-12-10', userId: seller2Id }).tickets.map((t) => t.userId)).toEqual([seller2Id])
  })

  it('zona horaria del negocio: la venta de las 23:30 cuenta el 9; con otra zona cambia de día', () => {
    const d9 = app.services.reports.salesDetail(adminId, { from: '2026-12-09', to: '2026-12-09' })
    expect(d9.timezone).toBe('America/Mexico_City')
    expect(d9.tickets.map((t) => t.userId)).toEqual([sellerId, sellerId, seller2Id])
    app.services.settings.update(app.superadminId, { 'app.timezone': 'UTC' })
    const utc9 = app.services.reports.salesDetail(adminId, { from: '2026-12-09', to: '2026-12-09' })
    expect(utc9.tickets.map((t) => t.userId)).toEqual([sellerId, sellerId])
  })

  it('reports.own: solo sus tickets; pedir a otro cajero es FORBIDDEN; sin permisos de reportes también', async () => {
    const own = app.services.reports.salesDetail(sellerId, { from: '2026-12-09', to: '2026-12-10' })
    expect(own.userId).toBe(sellerId)
    expect(own.tickets.every((t) => t.userId === sellerId)).toBe(true)
    expect(own.tickets).toHaveLength(2)
    expect(own.totals.total).toBe(2001)
    // Pedir explícitamente su propio id está permitido; el de otro no.
    expect(app.services.reports.salesDetail(sellerId, { from: '2026-12-09', to: '2026-12-10', userId: sellerId }).tickets).toHaveLength(2)
    expect(await codeOf(() => app.services.reports.salesDetail(sellerId, { from: '2026-12-09', to: '2026-12-10', userId: seller2Id }))).toBe('FORBIDDEN')
    expect(await codeOf(() => app.services.reports.salesDetail(sellerId, { from: '2026-12-09', to: '2026-12-10', userId: adminId, status: 'cancelled' }))).toBe('FORBIDDEN')
    app.services.users.setRolePermissions(app.superadminId, { roleKey: 'seller', permissionKeys: ['sales.create'] })
    expect(await codeOf(() => app.services.reports.salesDetail(sellerId, { from: '2026-12-09', to: '2026-12-10' }))).toBe('FORBIDDEN')
  })

  it('validación: rango invertido, más de 366 días, estado desconocido', async () => {
    const q = (i: object) => codeOf(() => app.services.reports.salesDetail(adminId, i))
    expect(await q({ from: '2026-12-10', to: '2026-12-09' })).toBe('ZOD')
    expect(await q({ from: '2025-01-01', to: '2026-12-09' })).toBe('ZOD')
    expect(await q({ from: '2026-12-01', to: '2026-12-09', status: 'held' })).toBe('ZOD')
    expect(await q({ from: '2025-12-09', to: '2026-12-09' })).toBe('OK')
  })

  it('sin consultas N+1: el número de consultas no crece con los tickets', async () => {
    const count = () => {
      const spy = vi.spyOn(app.handle.sqlite, 'prepare')
      app.services.reports.salesDetail(adminId, { from: '2026-12-01', to: '2026-12-31' })
      app.services.reports.sales(adminId, { from: '2026-12-01', to: '2026-12-31' })
      const n = spy.mock.calls.length
      spy.mockRestore()
      return n
    }
    const saleWithRefund = async () => {
      const s = await app.services.sales.complete(sellerId, cash([{ productId: jabonId, qty: 1 }], 1001))
      const line = s.sale.lines[0]!
      await app.services.refunds.refund(adminId, { saleId: s.sale.id, lines: [{ saleDetailId: line.id, qty: 1, restock: true }], method: 'cash', reason: 'Prueba N+1' })
    }
    await saleWithRefund()
    const before = count()
    for (let i = 0; i < 25; i++) await saleWithRefund()
    expect(count()).toBe(before)
    expect(app.services.reports.salesDetail(adminId, { from: '2026-12-01', to: '2026-12-31' }).tickets.length).toBeGreaterThanOrEqual(30)
  })

  it('byCashier: ventas brutas, devoluciones, netas, tickets y ticket promedio half-up; own solo se ve a sí mismo', async () => {
    const r = app.services.reports.sales(adminId, { from: '2026-12-09', to: '2026-12-10' })
    const row = (id: number) => r.byCashier.find((c) => c.userId === id)!
    // (1001 + 1000) / 2 = 1000.5 → 1001.
    expect(row(sellerId)).toMatchObject({ salesCount: 2, gross: 2001, refunds: 0, net: 2001, averageTicket: 1001 })
    expect(row(seller2Id)).toMatchObject({ salesCount: 1, gross: 4500, averageTicket: 4500 })
    expect(row(adminId)).toMatchObject({ salesCount: 1, gross: 10002, averageTicket: 10002 })
    // Devolución el día 10 de una venta del vendedor 1: cuenta para él y no cambia sus tickets.
    const sale = app.services.reports.salesDetail(adminId, { from: '2026-12-09', to: '2026-12-09', userId: sellerId }).tickets[0]!
    await app.services.refunds.refund(adminId, { saleId: sale.saleId, lines: [{ saleDetailId: sale.lines[0]!.saleDetailId, qty: 1, restock: true }], method: 'cash', reason: 'Cambio' })
    const after = app.services.reports.sales(adminId, { from: '2026-12-09', to: '2026-12-10' }).byCashier.find((c) => c.userId === sellerId)!
    expect(after).toMatchObject({ salesCount: 2, gross: 2001, refunds: 1001, net: 1000, averageTicket: 1001 })
    const own = app.services.reports.sales(sellerId, { from: '2026-12-09', to: '2026-12-10' })
    expect(own.byCashier.map((c) => c.userId)).toEqual([sellerId])
    expect(await codeOf(() => app.services.reports.sales(sellerId, { from: '2026-12-09', to: '2026-12-10', userId: seller2Id }))).toBe('FORBIDDEN')
  })

  it('cortes de caja: detalle por sesión (abierta y cerrada) con el mismo cálculo que el corte', async () => {
    app.services.cash.addMovement(adminId, { type: 'in', amount: 2000, reason: 'Cambio extra' })
    app.services.cash.addMovement(adminId, { type: 'out', amount: 500, reason: 'Garrafón de agua' })
    const sale = app.services.reports.salesDetail(adminId, { from: '2026-12-09', to: '2026-12-09', userId: sellerId }).tickets[0]!
    await app.services.refunds.refund(adminId, { saleId: sale.saleId, lines: [{ saleDetailId: sale.lines[0]!.saleDetailId, qty: 1, restock: true }], method: 'cash', reason: 'Cambio' })
    const live = app.services.cash.summary(adminId, null)!
    const open = app.services.reports.sales(adminId, { from: '2026-12-09', to: '2026-12-10' }).registers[0]!
    expect(open).toMatchObject({
      status: 'open',
      openingAmount: 10000,
      cashSales: live.cashSales,
      transferSales: 5002,
      movementsIn: 2000,
      movementsOut: 500,
      cashRefunds: 1001,
      salesCount: 4,
      expectedCash: null,
      expectedCashNow: live.expectedCash
    })
    expect(open.cashSales).toBe(1001 + 1000 + 4500 + 5000)
    const closed = app.services.cash.close(adminId, { countedCash: live.expectedCash - 100, notes: 'Faltó un peso' })
    const after = app.services.reports.sales(adminId, { from: '2026-12-09', to: '2026-12-10' }).registers[0]!
    expect(after).toMatchObject({ status: 'closed', expectedCash: closed.expectedCash, expectedCashNow: closed.expectedCash, countedCash: live.expectedCash - 100, difference: -100 })
    // reports.own: solo las cajas que abrió el usuario.
    expect(app.services.reports.sales(sellerId, { from: '2026-12-09', to: '2026-12-10' }).registers).toEqual([])
  })
})

describe('Bloque 4B · reporte de inventario valorizado', () => {
  let app: TestApp
  let adminId: number
  let sellerId: number
  let lacteosId: number
  let quesoId: number
  let lecheId: number
  let clavoId: number

  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    sellerId = await app.createUser('seller', 'vende1')
    lacteosId = app.services.catalog.createCategory(adminId, { name: 'Lácteos' }).id
    quesoId = app.services.products.create(adminId, { name: 'Queso panela', unitId: unitId(app, 'kg'), salePrice: 15000, categoryId: lacteosId, isPerishable: true, minStock: 500 }).id
    lecheId = app.services.products.create(adminId, { name: 'Leche', unitId: unitId(app, 'pza'), salePrice: 2800, categoryId: lacteosId, isPerishable: true, minStock: 5 }).id
    clavoId = app.services.products.create(adminId, { name: 'Clavo 1"', unitId: unitId(app, 'pza'), salePrice: 150, minStock: 0 }).id
    app.services.products.create(adminId, { name: 'Sin existencia', unitId: unitId(app, 'pza'), salePrice: 1000, minStock: 0 })
    const inactive = app.services.products.create(adminId, { name: 'Descontinuado', unitId: unitId(app, 'pza'), salePrice: 1000 }).id
    // Hoy: 9 dic. Queso: 333 g @ $123.45/kg (caduca 10 dic), 500 g @ $100.01/kg (caduca 20 ene), 200 g @ $99/kg (caduca 11 dic).
    app.services.inventory.receive(adminId, {
      items: [
        { productId: quesoId, qty: 333, unitCost: 12345, expiresAt: '2026-12-10' },
        { productId: quesoId, qty: 500, unitCost: 10001, expiresAt: '2027-01-20' },
        { productId: quesoId, qty: 200, unitCost: 9900, expiresAt: '2026-12-11' },
        { productId: lecheId, qty: 4, unitCost: 2000, expiresAt: '2026-12-12' },
        { productId: lecheId, qty: 6, unitCost: 2100, expiresAt: '2026-12-10' },
        { productId: clavoId, qty: 1000, unitCost: 33 },
        { productId: inactive, qty: 5, unitCost: 500 }
      ]
    })
    app.services.products.setActive(adminId, { productId: inactive, active: false })
    // Avanza a 11 dic: el lote de queso de 333 g y la leche de 6 piezas ya caducaron; el de 200 g caduca hoy (aún se vende).
    app.clock.set('2026-12-11T18:00:00.000Z')
  })
  afterEach(() => app.close())

  it('stock vendible sin caducados, valorización exacta a costo de lote y a precio de venta, caducados aparte', () => {
    const r = app.services.reports.inventory(adminId, {})
    expect(r.today).toBe('2026-12-11')
    expect(r.rows.map((p) => p.productName)).toEqual(['Clavo 1"', 'Leche', 'Queso panela', 'Sin existencia'])
    const queso = r.rows.find((p) => p.productId === quesoId)!
    // Vigente: 500 g + 200 g (el que caduca hoy sigue siendo vendible, DB-004 / RN-019).
    expect(queso.stock).toBe(700)
    // (500 × 10001 + 200 × 9900) / 1000 = 6980.5 → 6981 (un solo redondeo, sin flotantes).
    expect(queso.costValue).toBe(6981)
    // 700 g × $150.00/kg = $105.00.
    expect(queso.saleValue).toBe(10500)
    expect(queso.margin).toBe(10500 - 6981)
    expect(queso.status).toBe('ok')
    expect(queso).toMatchObject({ expiredQty: 333, expiredBatches: 1, expiringQty: 200, expiringBatches: 1 })
    // 333 × 12345 / 1000 = 4110.885 → 4111.
    expect(queso.expiredCostValue).toBe(4111)
    const leche = r.rows.find((p) => p.productId === lecheId)!
    expect(leche).toMatchObject({ stock: 4, minStock: 5, status: 'low', costValue: 8000, saleValue: 11200, expiredQty: 6, expiredBatches: 1, expiringQty: 4 })
    const clavo = r.rows.find((p) => p.productId === clavoId)!
    expect(clavo).toMatchObject({ stock: 1000, status: 'ok', costValue: 33000, saleValue: 150000, categoryName: null })
    expect(r.rows.find((p) => p.productName === 'Sin existencia')).toMatchObject({ stock: 0, status: 'out', costValue: 0, saleValue: 0 })
    expect(r.kpis).toEqual({
      activeSkus: 4,
      costValue: 6981 + 8000 + 33000,
      saleValue: 10500 + 11200 + 150000,
      margin: 10500 + 11200 + 150000 - (6981 + 8000 + 33000),
      lowStockCount: 2,
      outOfStockCount: 1,
      expiredBatches: 2,
      expiringBatches: 2,
      expiredCostValue: 4111 + 12600
    })
  })

  it('el stock vendible coincide con el del catálogo (misma regla DB-004)', () => {
    const r = app.services.reports.inventory(adminId, {})
    const catalog = app.services.ctx.repos.products.listAll('2026-12-11').filter((p) => p.isActive)
    for (const p of catalog) expect(r.rows.find((x) => x.productId === p.id)!.stock).toBe(p.stock)
  })

  it('filtros: categoría, bajo (incluye agotados), agotado y ventana de caducidad', async () => {
    const q = (i: object) => app.services.reports.inventory(adminId, i)
    expect(q({ categoryId: lacteosId }).rows.map((p) => p.productName)).toEqual(['Leche', 'Queso panela'])
    expect(q({ stockStatus: 'low' }).rows.map((p) => p.status)).toEqual(['low', 'out'])
    expect(q({ stockStatus: 'out' }).rows.map((p) => p.productName)).toEqual(['Sin existencia'])
    const wide = q({ expiryDays: 60 }).rows.find((p) => p.productId === quesoId)!
    expect([wide.expiringQty, wide.expiringBatches]).toEqual([700, 2])
    expect(await codeOf(() => q({ expiryDays: 0 }))).toBe('ZOD')
    expect(await codeOf(() => q({ stockStatus: 'raro' }))).toBe('ZOD')
  })

  it('permisos: inventory.view o reports.global; el Vendedor (products.view + reports.own) no ve costos', async () => {
    expect(await codeOf(() => app.services.reports.inventory(sellerId, {}))).toBe('FORBIDDEN')
    app.services.users.setRolePermissions(app.superadminId, { roleKey: 'seller', permissionKeys: ['inventory.view'] })
    expect(app.services.reports.inventory(sellerId, {}).rows.length).toBe(4)
    app.services.users.setRolePermissions(app.superadminId, { roleKey: 'seller', permissionKeys: ['reports.global'] })
    expect(app.services.reports.inventory(sellerId, undefined).rows.length).toBe(4)
  })
})

describe('Bloque 4B · reports:exportExcel', () => {
  let app: TestApp
  let dir: string
  let sellerId: number
  let seller2Id: number

  const read = async (buffer: Buffer | string) => {
    const wb = new ExcelJS.Workbook()
    const bytes = typeof buffer === 'string' ? readFileSync(buffer) : buffer
    await wb.xlsx.load(bytes as unknown as ArrayBuffer)
    return wb
  }

  /** Ningún valor de celda es fórmula y todo texto peligroso quedó con apóstrofo. */
  const assertNoFormulas = (wb: ExcelJS.Workbook) => {
    wb.eachSheet((sheet) =>
      sheet.eachRow((row) =>
        row.eachCell((cell) => {
          expect(cell.type).not.toBe(ExcelJS.ValueType.Formula)
          if (typeof cell.value === 'string') expect(cell.value).not.toMatch(/^[=+\-@\t\r]/)
        })
      )
    )
  }

  beforeEach(async () => {
    dir = makeTempDir('pos-4b-xlsx-')
    app = await createTestApp()
    const adminId = await app.createUser('admin', 'gerente')
    sellerId = await app.createUser('seller', 'vende1')
    seller2Id = await app.createUser('seller', 'vende2')
    app.services.users.update(app.superadminId, { userId: seller2Id, fullName: '+52 Cajero @malicioso' })
    const cat = app.services.catalog.createCategory(adminId, { name: '-Categoría' }).id
    const p = app.services.products.create(adminId, { name: '=SUM(1+1)', unitId: unitId(app, 'pza'), salePrice: 1999, categoryId: cat, minStock: 3 }).id
    const kg = app.services.products.create(adminId, { name: '@Jamón\tpeligroso', unitId: unitId(app, 'kg'), salePrice: 18000 }).id
    app.services.inventory.receive(adminId, { items: [{ productId: p, qty: 20, unitCost: 1234 }, { productId: kg, qty: 3000, unitCost: 12000 }] })
    app.services.cash.open(adminId, { openingAmount: 5000 })
    await app.services.sales.complete(sellerId, cash([{ productId: p, qty: 2 }], 3998))
    await app.services.sales.complete(seller2Id, cash([{ productId: kg, qty: 1250 }], 22500))
  })
  afterEach(() => {
    app.close()
    removeTempDir(dir)
  })

  it('las 6 vistas generan .xlsx válidos: hojas, encabezado con formato, autofiltro, formatos y sin fórmulas', async () => {
    const id = app.superadminId
    const f = { from: '2026-12-09', to: '2026-12-09' }
    const expected: Record<string, string[]> = {
      summary: ['Resumen general', 'Por día', 'Formas de pago', 'Parámetros'],
      salesDetail: ['Ventas con detalle', 'Tickets', 'Parámetros'],
      registers: ['Cortes de caja', 'Parámetros'],
      inventory: ['Inventario', 'Parámetros'],
      cashiers: ['Vendedores', 'Parámetros'],
      topProducts: ['Más vendidos', 'Parámetros']
    }
    for (const view of Object.keys(expected)) {
      const out = await app.services.reportExport.build(id, view === 'inventory' ? { view } : { view, filters: f })
      expect(out.suggestedName).toMatch(/\.xlsx$/)
      const wb = await read(out.buffer)
      expect(wb.worksheets.map((s) => s.name)).toEqual(expected[view])
      const first = wb.worksheets[0]!
      expect(first.getRow(1).font?.bold).toBe(true)
      expect((first.getRow(1).getCell(1).fill as ExcelJS.FillPattern).fgColor?.argb).toBe('FFE8EEF6')
      expect(first.views[0]).toMatchObject({ state: 'frozen', ySplit: 1 })
      expect(first.autoFilter).toBeTruthy()
      expect(first.getColumn(1).width).toBeGreaterThan(5)
      assertNoFormulas(wb)
    }

    const detail = await read((await app.services.reportExport.build(id, { view: 'salesDetail', filters: f })).buffer)
    const lines = detail.getWorksheet('Ventas con detalle')!
    expect(lines.getRow(1).values).toEqual([undefined, 'Folio', 'Fecha y hora', 'Cajero', 'Estado', 'Forma de pago', 'Producto', 'Cantidad', 'Unidad', 'Precio unitario', 'Descuento', 'Importe línea', 'Total ticket'])
    expect(lines.getCell('F2').value).toBe("'=SUM(1+1)")
    expect(lines.getCell('B2').value).toBe('2026-12-09 12:00')
    expect(lines.getCell('I2').value).toBe(19.99)
    expect(lines.getCell('I2').numFmt).toBe('"$"#,##0.00')
    expect(lines.getCell('L2').value).toBe(39.98)
    expect(lines.getCell('C3').value).toBe("'+52 Cajero @malicioso")
    expect(lines.getCell('F3').value).toBe("'@Jamón\tpeligroso")
    expect(lines.getCell('G3').value).toBe(1.25)
    expect(lines.getCell('G3').numFmt).toBe('#,##0.000')
    expect(lines.getCell('H3').value).toBe('kg')

    const inv = (await read((await app.services.reportExport.build(id, { view: 'inventory', filters: { stockStatus: 'all' } })).buffer)).getWorksheet('Inventario')!
    const invRow = [2, 3].map((r) => inv.getRow(r)).find((r) => r.getCell(2).value === "'=SUM(1+1)")!
    expect(invRow.getCell(3).value).toBe("'-Categoría")
    expect(invRow.getCell(5).value).toBe(18)
    // 18 × $12.34 = $222.12 a costo; 18 × $19.99 = $359.82 a precio de venta.
    expect(invRow.getCell(9).value).toBe(222.12)
    expect(invRow.getCell(10).value).toBe(359.82)
    expect(invRow.getCell(9).numFmt).toBe('"$"#,##0.00')

    const cashiers = (await read((await app.services.reportExport.build(id, { view: 'cashiers', filters: f })).buffer)).getWorksheet('Vendedores')!
    expect(cashiers.getRow(1).getCell(7).value).toBe('Ticket promedio')
    const names = [2, 3].map((r) => cashiers.getRow(r).getCell(1).value)
    expect(names).toContain("'+52 Cajero @malicioso")
  })

  it('reports.own: el .xlsx solo trae sus ventas; pedir a otro cajero o el inventario es FORBIDDEN', async () => {
    const f = { from: '2026-12-09', to: '2026-12-09' }
    // Ronda 2: los cortes de caja suman lo de todos los cajeros, así que con reports.own no se exportan.
    expect(await codeOf(() => app.services.reportExport.build(sellerId, { view: 'registers', filters: f }))).toBe('FORBIDDEN')
    for (const view of ['salesDetail', 'cashiers', 'summary', 'topProducts'] as const) {
      const wb = await read((await app.services.reportExport.build(sellerId, { view, filters: f })).buffer)
      wb.eachSheet((sheet) =>
        sheet.eachRow((row) =>
          row.eachCell((cell) => {
            expect(String(cell.value)).not.toContain('Cajero @malicioso')
            expect(String(cell.value)).not.toContain('Jamón')
          })
        )
      )
    }
    const detail = (await read((await app.services.reportExport.build(sellerId, { view: 'salesDetail', filters: f })).buffer)).getWorksheet('Tickets')!
    expect(detail.rowCount).toBe(2)
    for (const view of ['salesDetail', 'cashiers', 'summary', 'topProducts', 'registers'] as const) {
      expect(await codeOf(() => app.services.reportExport.build(sellerId, { view, filters: { ...f, userId: seller2Id } }))).toBe('FORBIDDEN')
    }
    expect(await codeOf(() => app.services.reportExport.build(sellerId, { view: 'inventory' }))).toBe('FORBIDDEN')
    expect(await codeOf(() => app.services.reportExport.build(sellerId, { view: 'otra', filters: f }))).toBe('ZOD')
    expect(await codeOf(() => app.services.reportExport.build(sellerId, { view: 'summary' }))).toBe('ZOD')
  })

  it('canal IPC: permisos antes del diálogo, archivo real re-leído, auditoría, cancelación y EBUSY', async () => {
    const dialogs: Array<{ name: string; options?: SaveExcelOptions }> = []
    let mode: 'save' | 'cancel' | 'busy' = 'save'
    const deps: IpcDeps = {
      services: app.services,
      session: new SessionManager(app.clock, () => 30),
      logger: { info: () => {}, error: () => {} },
      system: {
        pickBackupFile: async () => null,
        restartAfterRestore: () => {},
        saveExcelFile: async (name, content, options) => {
          dialogs.push({ name, options })
          if (mode === 'cancel') return null
          if (mode === 'busy') {
            throw new AppError('CONFLICT', `No se pudo guardar «${name}»: está abierto en otro programa (por ejemplo Excel) o es de solo lectura. Ciérralo e intenta de nuevo.`)
          }
          return writeExportFile(join(dir, name.replace(/\.xlsx$/, '')), content)
        }
      }
    }
    const invoke = createInvoker(deps)
    const handlers = new Map(allHandlers(deps).map((d) => [d.channel, invoke(d)]))
    const call = async <T,>(channel: string, input?: unknown) => (await handlers.get(channel)!(input)) as Result<T>
    const f = { from: '2026-12-09', to: '2026-12-09' }

    // Vendedor: pedir a otro cajero falla sin abrir el diálogo.
    await call(IPC.auth.login, { username: 'vende1', password: DEFAULT_PASSWORD })
    await call(IPC.auth.changePassword, { currentPassword: DEFAULT_PASSWORD, newPassword: 'NuevaClave123' })
    expect(await call(IPC.reports.exportExcel, { view: 'salesDetail', filters: { ...f, userId: seller2Id } })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(await call(IPC.reports.exportExcel, { view: 'inventory' })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(await call(IPC.reports.salesDetail, { ...f, userId: seller2Id })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(await call(IPC.reports.inventory, {})).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    const ownDetail = await call<SalesDetailDto>(IPC.reports.salesDetail, f)
    expect(ownDetail.ok && ownDetail.data.tickets.every((t) => t.userId === sellerId)).toBe(true)
    expect(dialogs).toEqual([])
    await call(IPC.auth.logout)

    await call(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    const inv = await call<InventoryReportDto>(IPC.reports.inventory, { stockStatus: 'all' })
    expect(inv.ok && inv.data.rows.length).toBe(2)
    const saved = await call<string>(IPC.reports.exportExcel, { view: 'salesDetail', filters: f })
    expect(saved).toMatchObject({ ok: true })
    const path = (saved as { data: string }).data
    expect(path).toBe(join(dir, 'ventas-detalle-2026-12-09-a-2026-12-09.xlsx'))
    expect(dialogs[0]!.options).toEqual({ title: 'Exportar reporte a Excel', fallbackName: 'reporte' })
    const wb = await read(path)
    expect(wb.getWorksheet('Tickets')!.rowCount).toBe(3)
    assertNoFormulas(wb)
    // Ya existe con ese nombre sin extensión escrita: no se sobrescribe en silencio.
    expect(await call(IPC.reports.exportExcel, { view: 'salesDetail', filters: f })).toMatchObject({ ok: false, code: 'CONFLICT' })
    mode = 'cancel'
    expect(await call(IPC.reports.exportExcel, { view: 'summary', filters: f })).toEqual({ ok: true, data: null })
    mode = 'busy'
    const busy = await call(IPC.reports.exportExcel, { view: 'cashiers', filters: f })
    expect(busy).toMatchObject({ ok: false, code: 'CONFLICT', message: expect.stringContaining('abierto en otro programa') })
    const exports = (await call<AuditPage>(IPC.audit.list, { action: 'report.exported' })) as { ok: true; data: AuditPage }
    expect(exports.data.items).toHaveLength(1)
    expect(exports.data.items[0]!.newData).toMatchObject({ report: 'salesDetail', format: 'xlsx', file: 'ventas-detalle-2026-12-09-a-2026-12-09.xlsx', rows: 2 })
    // Sin acciones de sistema: CONFLICT claro.
    const bareDeps = { ...deps, system: undefined }
    const bare = allHandlers(bareDeps).find((h) => h.channel === IPC.reports.exportExcel)!
    expect(await createInvoker(bareDeps)(bare)({ view: 'summary', filters: f })).toMatchObject({ ok: false, code: 'CONFLICT' })
  })
})

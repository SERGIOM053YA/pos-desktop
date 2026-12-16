import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ExcelJS from 'exceljs'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type { CompleteSaleInput } from '@shared/schemas'
import { AppError } from '../../electron/services/errors'
import { addTableSheet } from '../../electron/services/report-export.service'
import { createTestApp, type TestApp, unitId } from '../helpers/test-app'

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

const cash = (lines: CompleteSaleInput['lines'], cashReceived: number): CompleteSaleInput => ({ lines, payments: { cashReceived, transfers: [] } })

/** Cuenta ejecuciones reales de sentencias (all/get/run/iterate), no solo `prepare`: detecta N+1 con sentencias reutilizadas. */
function countExecutions(app: TestApp, fn: () => void): number {
  const proto = Object.getPrototypeOf(app.handle.sqlite.prepare('SELECT 1')) as Record<string, (...a: unknown[]) => unknown>
  const spies = (['all', 'get', 'run', 'iterate'] as const).map((m) => vi.spyOn(proto, m))
  try {
    fn()
    return spies.reduce((n, s) => n + s.mock.calls.length, 0)
  } finally {
    for (const s of spies) s.mockRestore()
  }
}

describe('ronda 2 · ventas, cortes y vendedores', () => {
  let app: TestApp
  let adminId: number
  let sellerId: number
  let seller2Id: number
  let jabonId: number

  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    sellerId = await app.createUser('seller', 'vende1')
    seller2Id = await app.createUser('seller', 'vende2')
    jabonId = app.services.products.create(adminId, { name: 'Jabón', unitId: unitId(app, 'pza'), salePrice: 1000 }).id
    app.services.inventory.receive(adminId, { items: [{ productId: jabonId, qty: 500, unitCost: 600 }] })
  })
  afterEach(() => app.close())

  it('ALTO 1: con reports.own + cash.open no se ven cortes (ni en pantalla ni en Excel), aunque haya abierto la caja', async () => {
    app.services.users.setRolePermissions(app.superadminId, { roleKey: 'seller', permissionKeys: ['sales.create', 'products.view', 'reports.own', 'cash.open'] })
    app.services.cash.open(sellerId, { openingAmount: 1000 })
    // Otro cajero vende en la caja que abrió el vendedor 1.
    await app.services.sales.complete(seller2Id, cash([{ productId: jabonId, qty: 7 }], 7000))
    const own = app.services.reports.sales(sellerId, { from: '2026-12-09', to: '2026-12-09' })
    expect(own.totals.salesCount).toBe(0)
    expect(own.registers).toEqual([])
    expect(await codeOf(() => app.services.reportExport.build(sellerId, { view: 'registers', filters: { from: '2026-12-09', to: '2026-12-09' } }))).toBe('FORBIDDEN')
    const global = app.services.reports.sales(adminId, { from: '2026-12-09', to: '2026-12-09' })
    expect(global.registers).toHaveLength(1)
    expect(global.registers[0]).toMatchObject({ cashSales: 7000, salesCount: 1 })
  })

  it('ALTO 2: sin N+1 contando ejecuciones de sentencias (detalle y resumen con devoluciones)', async () => {
    app.services.cash.open(adminId, { openingAmount: 0 })
    const saleWithRefund = async () => {
      const s = await app.services.sales.complete(sellerId, cash([{ productId: jabonId, qty: 2 }], 2000))
      await app.services.refunds.refund(adminId, { saleId: s.sale.id, lines: [{ saleDetailId: s.sale.lines[0]!.id, qty: 1, restock: true }], method: 'cash', reason: 'Prueba N+1' })
    }
    await saleWithRefund()
    const run = () =>
      countExecutions(app, () => {
        app.services.reports.salesDetail(adminId, { from: '2026-12-01', to: '2026-12-31' })
        app.services.reports.sales(adminId, { from: '2026-12-01', to: '2026-12-31' })
      })
    const one = run()
    for (let i = 0; i < 20; i++) await saleWithRefund()
    expect(run()).toBe(one)
    expect(app.services.reports.salesDetail(adminId, { from: '2026-12-01', to: '2026-12-31' }).tickets).toHaveLength(21)
  })

  it('MEDIO 7 y 8: devoluciones por transferencia no restan efectivo; pagos rechazados no cuentan en el detalle', async () => {
    app.services.cash.open(adminId, { openingAmount: 1000 })
    const a = await app.services.sales.complete(adminId, cash([{ productId: jabonId, qty: 3 }], 3000))
    await app.services.refunds.refund(adminId, { saleId: a.sale.id, lines: [{ saleDetailId: a.sale.lines[0]!.id, qty: 1, restock: true }], method: 'transfer', reason: 'Reembolso SPEI' })
    await app.services.refunds.refund(adminId, { saleId: a.sale.id, lines: [{ saleDetailId: a.sale.lines[0]!.id, qty: 1, restock: true }], method: 'cash', reason: 'Reembolso efectivo' })
    const b = await app.services.sales.complete(adminId, {
      lines: [{ productId: jabonId, qty: 2 }],
      payments: { cashReceived: 1000, transfers: [{ amount: 1000, reference: 'SPEI-RECHAZADA' }] }
    })
    const pending = b.sale.payments.find((p) => p.method === 'transfer')!
    app.services.payments.verify(adminId, { paymentId: pending.id, decision: 'reject', reason: 'No llegó' })
    const reg = app.services.reports.sales(adminId, { from: '2026-12-09', to: '2026-12-09' }).registers[0]!
    expect(reg.cashRefunds).toBe(1000)
    expect(reg.expectedCashNow).toBe(1000 + 3000 + 1000 - 1000)
    expect(reg.transferSales).toBe(0)
    const t = app.services.reports.salesDetail(adminId, { from: '2026-12-09', to: '2026-12-09' }).tickets.find((x) => x.saleId === b.sale.id)!
    expect(t.methods).toEqual(['cash'])
    expect([t.cashPaid, t.transferPaid]).toEqual([1000, 0])
  })

  it('MEDIO 9: reports:sales conserva 20 productos por omisión e informa el total', async () => {
    app.services.cash.open(adminId, { openingAmount: 0 })
    const ids = Array.from({ length: 22 }, (_, i) => app.services.products.create(adminId, { name: `Prod ${i}`, unitId: unitId(app, 'pza'), salePrice: 100 + i }).id)
    app.services.inventory.receive(adminId, { items: ids.map((productId) => ({ productId, qty: 5, unitCost: 50 })) })
    for (const productId of ids) await app.services.sales.complete(adminId, cash([{ productId, qty: 1 }], 200))
    const def = app.services.reports.sales(adminId, { from: '2026-12-09', to: '2026-12-09' })
    expect(def.topProducts).toHaveLength(20)
    expect(def.topProductsTotal).toBe(22)
    expect(app.services.reports.sales(adminId, { from: '2026-12-09', to: '2026-12-09', topProducts: 500 }).topProducts).toHaveLength(22)
  })

  it('ticket promedio exacto con montos cerca de 2^53 (sin flotantes)', () => {
    app.services.cash.open(adminId, { openingAmount: 0 })
    const insert = app.handle.sqlite.prepare(
      `INSERT INTO sales (folio, cash_register_id, user_id, status, subtotal, discount_total, total, created_at, completed_at)
       VALUES (@folio, 1, @userId, 'completed', @total, 0, @total, @at, @at)`
    )
    const totals = [3002399751580330, 3002399751580330, 3002399751580331]
    totals.forEach((total, i) => insert.run({ folio: `X-${i}`, userId: sellerId, total, at: '2026-12-09T18:00:00.000Z' }))
    const row = app.services.reports.sales(adminId, { from: '2026-12-09', to: '2026-12-09' }).byCashier.find((c) => c.userId === sellerId)!
    expect(row.gross).toBe(Number.MAX_SAFE_INTEGER)
    // 9007199254740991 / 3 = 3002399751580330.33 → 3002399751580330 (en float daría …331).
    expect(row.averageTicket).toBe(3002399751580330)
  })
})

describe('ronda 2 · inventario', () => {
  let app: TestApp
  let adminId: number

  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
  })
  afterEach(() => app.close())

  const lot = (productId: number, qty: number, cost: number, expires: string | null = null) =>
    app.handle.sqlite
      .prepare(
        `INSERT INTO inventory_batches (product_id, qty_received, qty_available, unit_cost, received_at, expires_at, status)
         VALUES (?, ?, ?, ?, '2026-12-01T00:00:00.000Z', ?, 'active')`
      )
      .run(productId, qty, qty, cost, expires)

  it('valorización exacta cuando Σ qty × costo supera 2^53', () => {
    const p = app.services.products.create(adminId, { name: 'Granel', unitId: unitId(app, 'kg'), salePrice: 100 }).id
    lot(p, 999_999_064, 123_456_789)
    const row = app.services.reports.inventory(adminId, {}).rows.find((r) => r.productId === p)!
    // 999999064 × 123456789 = 123456673444445496 → ÷ 1000 = 123456673444445.496 → 123456673444445 (en float daría …446).
    expect(row.costValue).toBe(123_456_673_444_445)
  })

  it('desborde de 64 bits en la valorización: error controlado (CONFLICT), no un SqliteError', async () => {
    const p = app.services.products.create(adminId, { name: 'Imposible', unitId: unitId(app, 'pza'), salePrice: 100 }).id
    for (let i = 0; i < 12; i++) lot(p, 1_000_000_000, 1_000_000_000)
    expect(await codeOf(() => app.services.reports.inventory(adminId, {}))).toBe('CONFLICT')
  })

  it('BE-4B-001: filas seguras una por una pero totales > MAX_SAFE_INTEGER → CONFLICT (costo, venta y caducado)', async () => {
    const pza = unitId(app, 'pza')
    const a = app.services.products.create(adminId, { name: 'Lote A', unitId: pza, salePrice: 100 }).id
    lot(a, 1_000_000_000, 5_000_000)
    // Cada fila cabe: 5e15 < 2^53 − 1 ≈ 9.007e15.
    const solo = app.services.reports.inventory(adminId, {})
    expect(solo.rows.find((r) => r.productId === a)!.costValue).toBe(5_000_000_000_000_000)
    expect(solo.kpis.costValue).toBe(5_000_000_000_000_000)
    const b = app.services.products.create(adminId, { name: 'Lote B', unitId: pza, salePrice: 100 }).id
    lot(b, 1_000_000_000, 5_000_000)
    // Σ costo = 1e16: ninguna fila desborda, el total sí.
    expect(await codeOf(() => app.services.reports.inventory(adminId, {}))).toBe('CONFLICT')
    expect(await codeOf(() => app.services.reports.inventory(adminId, { stockStatus: 'all' }))).toBe('CONFLICT')
    const err = (() => {
      try {
        app.services.reports.inventory(adminId, {})
      } catch (e) {
        return e as Error
      }
    })()
    expect(err?.message).toMatch(/excede el rango/)
    // Filtrar a un solo producto vuelve a caber.
    app.handle.sqlite.prepare('DELETE FROM inventory_batches WHERE product_id = ?').run(b)
    expect(await codeOf(() => app.services.reports.inventory(adminId, {}))).toBe('OK')

    // Σ valor a precio de venta: costo 1, precio 5e6 por pieza en dos productos.
    app.handle.sqlite.prepare('DELETE FROM inventory_batches WHERE product_id = ?').run(a)
    const c = app.services.products.create(adminId, { name: 'Venta C', unitId: pza, salePrice: 5_000_000 }).id
    const d = app.services.products.create(adminId, { name: 'Venta D', unitId: pza, salePrice: 5_000_000 }).id
    lot(c, 1_000_000_000, 1)
    expect(app.services.reports.inventory(adminId, {}).kpis.saleValue).toBe(5_000_000_000_000_000)
    lot(d, 1_000_000_000, 1)
    expect(await codeOf(() => app.services.reports.inventory(adminId, {}))).toBe('CONFLICT')
    app.handle.sqlite.prepare('DELETE FROM inventory_batches WHERE product_id IN (?, ?)').run(c, d)

    // Σ costo caducado: los lotes caducados no cuentan en el vendible, pero sí en su tarjeta.
    lot(a, 1_000_000_000, 5_000_000, '2026-12-01')
    expect(app.services.reports.inventory(adminId, {}).kpis.expiredCostValue).toBe(5_000_000_000_000_000)
    lot(b, 1_000_000_000, 5_000_000, '2026-12-01')
    expect(await codeOf(() => app.services.reports.inventory(adminId, {}))).toBe('CONFLICT')
  })

  it('las tarjetas KPI se calculan sobre las filas filtradas', () => {
    const a = app.services.products.create(adminId, { name: 'Producto A', unitId: unitId(app, 'pza'), salePrice: 100, minStock: 5 }).id
    app.services.products.create(adminId, { name: 'Producto B', unitId: unitId(app, 'pza'), salePrice: 100 })
    lot(a, 2, 40)
    const all = app.services.reports.inventory(adminId, {})
    const low = app.services.reports.inventory(adminId, { stockStatus: 'low' })
    const out = app.services.reports.inventory(adminId, { stockStatus: 'out' })
    expect(all.kpis).toMatchObject({ activeSkus: 2, costValue: 80, lowStockCount: 2, outOfStockCount: 1 })
    expect(low.kpis).toMatchObject({ activeSkus: 2, costValue: 80 })
    expect(out.kpis).toMatchObject({ activeSkus: 1, costValue: 0, lowStockCount: 1, outOfStockCount: 1 })
  })
})

describe('ronda 2 · formato de las hojas y entrada del Renderer', () => {
  it('relleno en todo el encabezado y encabezados neutralizados', async () => {
    const wb = new ExcelJS.Workbook()
    addTableSheet(wb, {
      name: 'Prueba',
      columns: [
        { header: '=Uno', width: 10, kind: 'text' },
        { header: 'Dos', width: 10, kind: 'money' },
        { header: 'Tres', width: 10, kind: 'int' }
      ],
      rows: [['@x', -150, 3]]
    })
    const sheet = wb.getWorksheet('Prueba')!
    expect(sheet.getRow(1).values).toEqual([undefined, "'=Uno", 'Dos', 'Tres'])
    for (const c of [1, 2, 3]) expect((sheet.getRow(1).getCell(c).fill as ExcelJS.FillPattern).fgColor?.argb).toBe('FFE8EEF6')
    expect(sheet.getCell('A2').value).toBe("'@x")
    expect(sheet.getCell('B2').value).toBe(-1.5)
    expect(sheet.getCell('C2').numFmt).toBe('#,##0')
  })

  it('el Main ignora filas o datos extra que mande el Renderer: siempre re-consulta', async () => {
    const app = await createTestApp()
    try {
      const out = await app.services.reportExport.build(app.superadminId, {
        view: 'cashiers',
        filters: { from: '2026-12-09', to: '2026-12-09' },
        rows: [['=CMD()', 1]],
        byCashier: [{ userName: 'Inventado' }]
      })
      const wb = new ExcelJS.Workbook()
      await wb.xlsx.load(out.buffer as unknown as ArrayBuffer)
      expect(wb.getWorksheet('Vendedores')!.rowCount).toBe(1)
      expect(out.rowCount).toBe(0)
    } finally {
      app.close()
    }
  })
})

describe('ronda 2 · code splitting de Reportes (ALTO 3)', () => {
  const SRC = resolve(__dirname, '../../src')
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name)
      return statSync(full).isDirectory() ? files(full) : /\.(tsx?|mts)$/.test(name) ? [full] : []
    })

  /** Ruta absoluta (sin extensión) de un especificador de import: alias @/, relativo o paquete (null). */
  const resolveSpec = (from: string, spec: string): string | null => {
    const base = spec.startsWith('@/') ? join(SRC, spec.slice(2)) : spec.startsWith('.') ? resolve(dirname(from), spec) : null
    return base === null ? null : base.replace(/\.(tsx?|mts|js)$/, '')
  }
  const REPORTS = join(SRC, 'pages', 'reports')

  it('ReportsPage y sus gráficos solo se cargan con import() dinámico desde fuera de pages/reports (cualquier forma de ruta)', () => {
    const offenders: string[] = []
    for (const file of files(SRC)) {
      if (file.startsWith(REPORTS + sep)) continue
      const text = readFileSync(file, 'utf8')
      const specs = [
        ...text.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]/gm),
        ...text.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)
      ].map((m) => m[1]!)
      for (const spec of specs) {
        const target = resolveSpec(file, spec)
        if (target !== null && (target === REPORTS || target.startsWith(REPORTS + sep))) offenders.push(`${relative(SRC, file)} → ${spec}`)
      }
    }
    expect(offenders).toEqual([])
    const shell = readFileSync(join(SRC, 'app/Shell.tsx'), 'utf8')
    expect(shell).toMatch(/reports:\s*\(\)\s*=>\s*import\('@\/pages\/reports\/ReportsPage'\)/)
  })
})

describe('ronda 3 · ramas pendientes', () => {
  let app: TestApp
  let adminId: number
  let sellerId: number
  let jabonId: number

  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    sellerId = await app.createUser('seller', 'vende1')
    jabonId = app.services.products.create(adminId, { name: 'Jabón', unitId: unitId(app, 'pza'), salePrice: 1000 }).id
    app.services.inventory.receive(adminId, { items: [{ productId: jabonId, qty: 100, unitCost: 600 }] })
  })
  afterEach(() => app.close())

  const lot = (productId: number, qty: number, cost: number, expires: string | null = null) =>
    app.handle.sqlite
      .prepare(
        `INSERT INTO inventory_batches (product_id, qty_received, qty_available, unit_cost, received_at, expires_at, status)
         VALUES (?, ?, ?, ?, '2026-12-01T00:00:00.000Z', ?, 'active')`
      )
      .run(productId, qty, qty, cost, expires)

  it('desborde del valor a precio de venta (MoneyError) y existencia fuera de entero seguro: CONFLICT controlado', async () => {
    const caro = app.services.products.create(adminId, { name: 'Muy caro', unitId: unitId(app, 'pza'), salePrice: 1_000_000_000 }).id
    lot(caro, 1_000_000_000, 1)
    expect(await codeOf(() => app.services.reports.inventory(adminId, {}))).toBe('CONFLICT')
    app.handle.sqlite.prepare('DELETE FROM inventory_batches WHERE product_id = ?').run(caro)
    expect(await codeOf(() => app.services.reports.inventory(adminId, {}))).toBe('OK')
    app.handle.sqlite.prepare("UPDATE inventory_batches SET qty_received = 9007199254740993, qty_available = 9007199254740993, unit_cost = 0 WHERE product_id = ?").run(jabonId)
    expect(await codeOf(() => app.services.reports.inventory(adminId, {}))).toBe('CONFLICT')
    // Un lote caducado enorme solo pasa por la cantidad caducada: tampoco se redondea en silencio.
    app.handle.sqlite.prepare("UPDATE inventory_batches SET expires_at = '2026-12-01' WHERE product_id = ?").run(jabonId)
    expect(await codeOf(() => app.services.reports.inventory(adminId, {}))).toBe('CONFLICT')
  })

  it('el costo caducado de las tarjetas respeta el filtro', () => {
    const otro = app.services.products.create(adminId, { name: 'Leche', unitId: unitId(app, 'pza'), salePrice: 2000, minStock: 10 }).id
    lot(otro, 3, 1500, '2026-12-01')
    lot(jabonId, 2, 700, '2026-12-01')
    expect(app.services.reports.inventory(adminId, {}).kpis.expiredCostValue).toBe(4500 + 1400)
    expect(app.services.reports.inventory(adminId, { stockStatus: 'out' }).kpis.expiredCostValue).toBe(4500)
  })

  it('las transferencias pendientes sí aparecen en el detalle (solo se excluyen las rechazadas)', async () => {
    app.services.cash.open(adminId, { openingAmount: 0 })
    const s = await app.services.sales.complete(adminId, {
      lines: [{ productId: jabonId, qty: 2 }],
      payments: { cashReceived: 500, transfers: [{ amount: 1500, reference: 'SPEI-PEND' }] }
    })
    const t = app.services.reports.salesDetail(adminId, { from: '2026-12-09', to: '2026-12-09' }).tickets.find((x) => x.saleId === s.sale.id)!
    expect(t.methods).toEqual(['cash', 'transfer'])
    expect([t.cashPaid, t.transferPaid]).toEqual([500, 1500])
  })

  it('con reports.global, filtrar por cajero limita los cortes a las cajas que abrió', async () => {
    app.services.cash.open(adminId, { openingAmount: 0 })
    const r = (userId: number | null) => app.services.reports.sales(app.superadminId, { from: '2026-12-09', to: '2026-12-09', userId }).registers
    expect(r(null)).toHaveLength(1)
    expect(r(adminId)).toHaveLength(1)
    expect(r(sellerId)).toEqual([])
  })

  it('ventas con detalle: el Main ignora tickets que mande el Renderer', async () => {
    const out = await app.services.reportExport.build(sellerId, {
      view: 'salesDetail',
      filters: { from: '2026-12-09', to: '2026-12-09', tickets: [{ folio: '=CMD()' }] },
      data: { tickets: [{ folio: 'Inventado' }] }
    })
    expect(out.rowCount).toBe(0)
  })

  it('el Excel de «Más vendidos» avisa si la hoja no trae todos los productos', async () => {
    app.services.cash.open(adminId, { openingAmount: 0 })
    const otro = app.services.products.create(adminId, { name: 'Cloro', unitId: unitId(app, 'pza'), salePrice: 500 }).id
    app.services.inventory.receive(adminId, { items: [{ productId: otro, qty: 10, unitCost: 100 }] })
    await app.services.sales.complete(adminId, cash([{ productId: jabonId, qty: 1 }, { productId: otro, qty: 1 }], 1500))
    const params = async (topProducts: number) => {
      const out = await app.services.reportExport.build(adminId, { view: 'topProducts', filters: { from: '2026-12-09', to: '2026-12-09', topProducts } })
      const wb = new ExcelJS.Workbook()
      await wb.xlsx.load(out.buffer as unknown as ArrayBuffer)
      const sheet = wb.getWorksheet('Parámetros')!
      const map = new Map<string, unknown>()
      sheet.eachRow((row, n) => n > 1 && map.set(String(row.getCell(1).value), row.getCell(2).value))
      return { rows: wb.getWorksheet('Más vendidos')!.rowCount - 1, map }
    }
    const partial = await params(1)
    expect(partial.rows).toBe(1)
    expect(partial.map.get('Productos en el periodo')).toBe(2)
    expect(partial.map.get('Lista completa')).toBe('No: solo los primeros 1 por venta neta')
    expect((await params(500)).map.get('Lista completa')).toBe('Sí')
  })
})

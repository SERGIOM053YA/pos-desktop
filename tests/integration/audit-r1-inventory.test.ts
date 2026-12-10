import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AppError } from '../../electron/services/errors'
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

describe('DB-004: el stock vendible excluye lotes caducados', () => {
  let app: TestApp
  let adminId: number
  let quesoId: number
  let expiringBatch: number
  let freshBatch: number

  beforeEach(async () => {
    app = await createTestApp() // reloj: 2026-12-09T18:00Z (12:00 en Ciudad de México)
    adminId = await app.createUser('admin', 'gerente')
    quesoId = app.services.products.create(adminId, {
      name: 'Queso panela',
      unitId: unitId(app, 'kg'),
      salePrice: 15000,
      minStock: 2000,
      isPerishable: true,
      barcodes: [{ code: '4006381333931', type: 'EAN13' }]
    }).id
    const r = app.services.inventory.receive(adminId, {
      items: [
        { productId: quesoId, qty: 10000, unitCost: 9000, lotNumber: 'VIEJO', expiresAt: '2026-12-15' },
        { productId: quesoId, qty: 1000, unitCost: 9000, lotNumber: 'NUEVO', expiresAt: '2027-01-31' }
      ]
    })
    ;[expiringBatch, freshBatch] = r.batchIds as [number, number]
  })
  afterEach(() => app.close())

  const shownStock = () => ({
    get: app.services.products.get(adminId, { productId: quesoId }).stock,
    list: app.services.products.search(adminId, {}).items.find((p) => p.id === quesoId)!.stock,
    text: app.services.products.search(adminId, { query: 'panela' }).items.find((p) => p.id === quesoId)!.stock,
    code: app.services.products.findByCode(adminId, { code: '4006381333931' })!.stock,
    inventory: app.services.inventory.stock(adminId, quesoId)
  })

  it('antes de caducar cuenta todo; el día de caducidad todavía se vende', () => {
    expect(shownStock()).toEqual({ get: 11000, list: 11000, text: 11000, code: 11000, inventory: 11000 })
    app.clock.set('2026-12-15T23:00:00.000Z') // 17:00 del 15 en Ciudad de México: caduca hoy, aún vendible
    expect(shownStock().get).toBe(11000)
  })

  it('usa la fecha local del negocio: a las 03:00 UTC del 16 todavía es 15 en México', () => {
    app.clock.set('2026-12-16T03:00:00.000Z')
    expect(shownStock().inventory).toBe(11000)
    app.services.settings.update(app.superadminId, { 'app.timezone': 'Europe/Madrid' })
    expect(shownStock().inventory).toBe(1000)
  })

  it('un lote caducado no suma en ProductDto.stock ni en el stock de inventario', () => {
    app.clock.set('2026-12-16T18:00:00.000Z')
    expect(shownStock()).toEqual({ get: 1000, list: 1000, text: 1000, code: 1000, inventory: 1000 })
    // Lo mostrado coincide con lo que el asignador FEFO puede vender.
    expect(app.services.inventory.allocationFor(quesoId, 1000)).toEqual([{ batchId: freshBatch, qty: 1000, unitCost: 9000 }])
    expect(() => app.services.inventory.allocationFor(quesoId, 1001)).toThrow(/vigentes/)
  })

  it('el lote caducado no oculta la alerta de stock bajo y aparece como caducado', () => {
    expect(app.services.inventory.alerts(adminId).lowStock.map((l) => l.productId)).not.toContain(quesoId)
    app.clock.set('2026-12-16T18:00:00.000Z')
    const alerts = app.services.inventory.alerts(adminId)
    expect(alerts.lowStock).toEqual([expect.objectContaining({ productId: quesoId, stock: 1000, minStock: 2000 })])
    expect(alerts.expired.map((b) => b.batchId)).toEqual([expiringBatch])
  })

  it('adjust_in sobre un lote caducado se rechaza con EXPIRED_BATCH; la merma sí procede', async () => {
    app.services.inventory.adjust(adminId, { batchId: expiringBatch, type: 'adjust_out', qty: 500, reason: 'Conteo físico' })
    app.clock.set('2026-12-16T18:00:00.000Z')
    expect(
      await codeOf(() =>
        app.services.inventory.adjust(adminId, { batchId: expiringBatch, type: 'adjust_in', qty: 500, reason: 'Se encontró en bodega' })
      )
    ).toBe('EXPIRED_BATCH')
    expect(app.services.inventory.listBatches(adminId, { productId: quesoId, includeClosed: true }).find((b) => b.id === expiringBatch)!.qtyAvailable).toBe(9500)
    const waste = app.services.inventory.adjust(adminId, { batchId: expiringBatch, type: 'waste', qty: 9500, reason: 'Caducado' })
    expect(waste.status).toBe('written_off')
    // Un lote vigente sí admite adjust_in (hasta lo recibido).
    app.services.inventory.adjust(adminId, { batchId: freshBatch, type: 'adjust_out', qty: 100, reason: 'Conteo' })
    expect(app.services.inventory.adjust(adminId, { batchId: freshBatch, type: 'adjust_in', qty: 100, reason: 'Recuento' }).qtyAvailable).toBe(1000)
  })
})

describe('InventoryService.receipts() (TEST-002)', () => {
  let app: TestApp
  let adminId: number
  let sellerId: number
  let jabonId: number
  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    sellerId = await app.createUser('seller', 'vende1')
    jabonId = app.services.products.create(adminId, { name: 'Jabón', unitId: unitId(app, 'pza'), salePrice: 2500 }).id
  })
  afterEach(() => app.close())

  it('lista las entradas de la más reciente a la más antigua, con paginación y conteo de líneas', async () => {
    app.services.inventory.receive(adminId, { supplierName: 'Prov A', items: [{ productId: jabonId, qty: 5, unitCost: 1000 }] })
    app.services.inventory.receive(adminId, {
      supplierName: 'Prov B',
      items: [
        { productId: jabonId, qty: 1, unitCost: 1000 },
        { productId: jabonId, qty: 2, unitCost: 1000 }
      ]
    })
    const all = app.services.inventory.receipts(adminId, {})
    expect(all.map((r) => [r.folio, r.supplierName, r.itemCount])).toEqual([
      ['E-000002', 'Prov B', 2],
      ['E-000001', 'Prov A', 1]
    ])
    expect(all[0]!.userName).toBe('Usuario admin 1')
    expect(app.services.inventory.receipts(adminId, { limit: 1, offset: 1 }).map((r) => r.folio)).toEqual(['E-000001'])
    expect(app.services.inventory.receipts(adminId, undefined)).toHaveLength(2)
    expect(await codeOf(() => app.services.inventory.receipts(sellerId, {}))).toBe('FORBIDDEN')
  })
})

describe('DB-006: código principal acotado al producto', () => {
  let app: TestApp
  let adminId: number
  let sellerId: number
  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    sellerId = await app.createUser('seller', 'vende1')
  })
  afterEach(() => app.close())

  const create = (name: string, codes: string[]) =>
    app.services.products.create(adminId, {
      name,
      unitId: unitId(app, 'pza'),
      salePrice: 1000,
      barcodes: codes.map((code) => ({ code, type: 'EAN13' as const }))
    })

  it('ProductService.setPrimaryBarcode cambia el principal y audita', async () => {
    const p = create('Refresco', ['4006381333931', '5901234123457'])
    const [first, second] = p.barcodes
    expect(first!.isPrimary).toBe(true)
    const after = app.services.products.setPrimaryBarcode(adminId, { barcodeId: second!.id })
    expect(after.primaryBarcode).toBe(second!.code)
    expect(after.barcodes.filter((b) => b.isPrimary).map((b) => b.id)).toEqual([second!.id])
    expect(await codeOf(() => app.services.products.setPrimaryBarcode(adminId, { barcodeId: 99999 }))).toBe('NOT_FOUND')
    expect(await codeOf(() => app.services.products.setPrimaryBarcode(sellerId, { barcodeId: first!.id }))).toBe('FORBIDDEN')
  })

  it('el repositorio no toca ningún código si el código no pertenece al producto', () => {
    const a = create('Producto A', ['4006381333931', '5901234123457'])
    const b = create('Producto B', ['0012345678905', '4012345678901'])
    const foreign = b.barcodes.find((x) => !x.isPrimary)!
    const changed = app.handle.transaction(() => app.services.ctx.repos.products.setPrimaryBarcode(a.id, foreign.id))
    expect(changed).toBe(false)
    const primaries = (id: number) => app.services.ctx.repos.products.listBarcodes(id).filter((x) => x.isPrimary).map((x) => x.code)
    expect(primaries(a.id)).toEqual(['4006381333931'])
    expect(primaries(b.id)).toEqual(['0012345678905'])
    // Un cambio válido en A no toca el código principal de B.
    const aSecond = a.barcodes.find((x) => !x.isPrimary)!
    expect(app.handle.transaction(() => app.services.ctx.repos.products.setPrimaryBarcode(a.id, aSecond.id))).toBe(true)
    expect(primaries(a.id)).toEqual(['5901234123457'])
    expect(primaries(b.id)).toEqual(['0012345678905'])
  })

  it('la búsqueda por texto (FTS) sigue funcionando sin manipular la consulta', () => {
    create('Galletas de avena', [])
    create('Galletas de chocolate', [])
    const r = app.services.products.search(adminId, { query: 'galle choco' })
    expect(r.items.map((p) => p.name)).toEqual(['Galletas de chocolate'])
    expect(r.total).toBe(1)
  })
})

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { lineAmount } from '@shared/money'
import { AppError } from '../../electron/services/errors'
import { auditActions, createTestApp, type TestApp, unitId } from '../helpers/test-app'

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

const count = (app: TestApp, table: string) =>
  (app.handle.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n

describe('entradas de mercancía y lotes (RF-006, RF-007)', () => {
  let app: TestApp
  let adminId: number
  let sellerId: number
  let jamonId: number
  let jabonId: number
  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    sellerId = await app.createUser('seller', 'vende1')
    jamonId = app.services.products.create(adminId, {
      name: 'Jamón de pavo',
      unitId: unitId(app, 'kg'),
      salePrice: 18000,
      minStock: 2000,
      isPerishable: true
    }).id
    jabonId = app.services.products.create(adminId, {
      name: 'Jabón de barra',
      unitId: unitId(app, 'pza'),
      salePrice: 2500,
      minStock: 5
    }).id
  })
  afterEach(() => app.close())

  it('CA-007: una entrada crea un lote por línea, su movimiento y actualiza la existencia', () => {
    const r = app.services.inventory.receive(adminId, {
      supplierName: 'Carnes del Norte',
      items: [
        { productId: jamonId, qty: 15000, unitCost: 12000, lotNumber: 'L-77', expiresAt: '2026-12-20' },
        { productId: jabonId, qty: 24, unitCost: 1500 }
      ]
    })
    expect(r.folio).toBe('E-000001')
    expect(r.batchIds).toHaveLength(2)
    expect(app.services.inventory.stock(adminId, jamonId)).toBe(15000)
    expect(app.services.inventory.stock(adminId, jabonId)).toBe(24)
    const movements = app.services.inventory.movements(adminId, { productId: jamonId })
    expect(movements).toEqual([expect.objectContaining({ type: 'receipt', qtyDelta: 15000, batchId: r.batchIds[0] })])
    expect(app.services.inventory.receive(adminId, { items: [{ productId: jabonId, qty: 1, unitCost: 0 }] }).folio).toBe('E-000002')
    expect(auditActions(app)).toContain('inventory.receipt_created')
  })

  it('perecedero sin caducidad o ya caducado se rechaza; no perecedero con caducidad también', async () => {
    expect(await codeOf(() => app.services.inventory.receive(adminId, { items: [{ productId: jamonId, qty: 1000, unitCost: 1 }] }))).toBe('VALIDATION')
    expect(
      await codeOf(() =>
        app.services.inventory.receive(adminId, { items: [{ productId: jamonId, qty: 1000, unitCost: 1, expiresAt: '2026-12-08' }] })
      )
    ).toBe('EXPIRED_BATCH')
    expect(
      await codeOf(() =>
        app.services.inventory.receive(adminId, { items: [{ productId: jabonId, qty: 1, unitCost: 1, expiresAt: '2027-01-01' }] })
      )
    ).toBe('VALIDATION')
    expect(
      await codeOf(() =>
        app.services.inventory.receive(adminId, { items: [{ productId: jamonId, qty: 1000, unitCost: 1, expiresAt: '2026-02-30' }] })
      )
    ).toBe('ZOD')
  })

  it('una línea inválida revierte la entrada completa y no consume folio', async () => {
    app.services.products.setActive(adminId, { productId: jabonId, active: false })
    expect(
      await codeOf(() =>
        app.services.inventory.receive(adminId, {
          items: [
            { productId: jamonId, qty: 1000, unitCost: 1, expiresAt: '2026-12-31' },
            { productId: jabonId, qty: 1, unitCost: 1 }
          ]
        })
      )
    ).toBe('VALIDATION')
    expect(count(app, 'inventory_batches')).toBe(0)
    expect(count(app, 'stock_receipts')).toBe(0)
    app.services.products.setActive(adminId, { productId: jabonId, active: true })
    expect(app.services.inventory.receive(adminId, { items: [{ productId: jabonId, qty: 1, unitCost: 1 }] }).folio).toBe('E-000001')
  })

  it('cantidades fraccionarias o cero se rechazan (unidad base entera)', async () => {
    expect(await codeOf(() => app.services.inventory.receive(adminId, { items: [{ productId: jabonId, qty: 1.5, unitCost: 1 }] }))).toBe('ZOD')
    expect(await codeOf(() => app.services.inventory.receive(adminId, { items: [{ productId: jabonId, qty: 0, unitCost: 1 }] }))).toBe('ZOD')
    expect(await codeOf(() => app.services.inventory.receive(adminId, { items: [] }))).toBe('ZOD')
  })

  it('el Vendedor no registra entradas ni ajustes, ni consulta lotes', async () => {
    expect(await codeOf(() => app.services.inventory.receive(sellerId, { items: [{ productId: jabonId, qty: 1, unitCost: 1 }] }))).toBe('FORBIDDEN')
    const { batchIds } = app.services.inventory.receive(adminId, { items: [{ productId: jabonId, qty: 5, unitCost: 1 }] })
    expect(
      await codeOf(() => app.services.inventory.adjust(sellerId, { batchId: batchIds[0], type: 'waste', qty: 1, reason: 'Roto' }))
    ).toBe('FORBIDDEN')
    expect(await codeOf(() => app.services.inventory.listBatches(sellerId, { productId: jabonId }))).toBe('FORBIDDEN')
    // Pero sí ve la existencia del producto en el catálogo.
    expect(app.services.products.get(sellerId, { productId: jabonId }).stock).toBe(5)
  })
})

describe('ajustes y mermas (RN-006, RN-016)', () => {
  let app: TestApp
  let adminId: number
  let productId: number
  let batchId: number
  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    productId = app.services.products.create(adminId, { name: 'Refresco 600 ml', unitId: unitId(app, 'pza'), salePrice: 2000 }).id
    batchId = app.services.inventory.receive(adminId, { items: [{ productId, qty: 10, unitCost: 1200 }] }).batchIds[0]!
  })
  afterEach(() => app.close())

  it('merma con motivo descuenta del lote y queda en movimientos y auditoría', () => {
    const b = app.services.inventory.adjust(adminId, { batchId, type: 'waste', qty: 3, reason: 'Botellas rotas' })
    expect(b.qtyAvailable).toBe(7)
    const [m] = app.services.inventory.movements(adminId, { productId })
    expect(m).toMatchObject({ type: 'waste', qtyDelta: -3, reason: 'Botellas rotas' })
    const log = app.handle.sqlite.prepare("SELECT reason FROM audit_logs WHERE action = 'inventory.waste'").get()
    expect(log).toEqual({ reason: 'Botellas rotas' })
  })

  it('sin motivo se rechaza', async () => {
    expect(await codeOf(() => app.services.inventory.adjust(adminId, { batchId, type: 'adjust_out', qty: 1, reason: '  ' }))).toBe('ZOD')
  })

  it('un ajuste que dejaría el lote negativo se rechaza sin cambiar nada', async () => {
    expect(await codeOf(() => app.services.inventory.adjust(adminId, { batchId, type: 'adjust_out', qty: 11, reason: 'Conteo' }))).toBe(
      'INSUFFICIENT_STOCK'
    )
    expect(app.services.inventory.stock(adminId, productId)).toBe(10)
    expect(app.services.inventory.movements(adminId, { productId })).toHaveLength(1)
  })

  it('un ajuste de entrada no puede superar lo recibido; repone y reactiva un lote agotado', async () => {
    app.services.inventory.adjust(adminId, { batchId, type: 'adjust_out', qty: 10, reason: 'Conteo físico' })
    expect(app.services.inventory.listBatches(adminId, { productId })).toHaveLength(0)
    expect(app.services.inventory.listBatches(adminId, { productId, includeClosed: true })[0]!.status).toBe('depleted')
    expect(await codeOf(() => app.services.inventory.adjust(adminId, { batchId, type: 'adjust_in', qty: 11, reason: 'Recuento' }))).toBe(
      'CONFLICT'
    )
    const b = app.services.inventory.adjust(adminId, { batchId, type: 'adjust_in', qty: 4, reason: 'Recuento: estaban en bodega' })
    expect(b).toMatchObject({ qtyAvailable: 4, status: 'active' })
  })

  it('una merma total da de baja el lote y ya no admite movimientos', async () => {
    const b = app.services.inventory.adjust(adminId, { batchId, type: 'waste', qty: 10, reason: 'Lote contaminado' })
    expect(b.status).toBe('written_off')
    expect(app.services.inventory.stock(adminId, productId)).toBe(0)
    expect(await codeOf(() => app.services.inventory.adjust(adminId, { batchId, type: 'adjust_in', qty: 1, reason: 'Error' }))).toBe(
      'CONFLICT'
    )
  })

  it('lote inexistente', async () => {
    expect(await codeOf(() => app.services.inventory.adjust(adminId, { batchId: 999, type: 'waste', qty: 1, reason: 'X roto' }))).toBe(
      'NOT_FOUND'
    )
  })
})

describe('caducidades, FEFO y alertas (RF-007, CA-009)', () => {
  let app: TestApp
  let adminId: number
  let jamonId: number
  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    jamonId = app.services.products.create(adminId, {
      name: 'Jamón de pavo',
      unitId: unitId(app, 'kg'),
      salePrice: 18000,
      minStock: 2000,
      isPerishable: true
    }).id
  })
  afterEach(() => app.close())

  it('la asignación usa FEFO real sobre la base y nunca un lote caducado', () => {
    const late = app.services.inventory.receive(adminId, {
      items: [{ productId: jamonId, qty: 5000, unitCost: 12000, expiresAt: '2027-01-15' }]
    }).batchIds[0]
    app.clock.advanceMinutes(60)
    const soon = app.services.inventory.receive(adminId, {
      items: [{ productId: jamonId, qty: 300, unitCost: 11000, expiresAt: '2026-12-12' }]
    }).batchIds[0]

    const plan = app.services.inventory.allocationFor(jamonId, 350)
    expect(plan).toEqual([
      { batchId: soon, qty: 300, unitCost: 11000 },
      { batchId: late, qty: 50, unitCost: 12000 }
    ])
    // Costo de lo consumido con redondeo por línea de lote.
    expect(lineAmount(300, 11000, 1000) + lineAmount(50, 12000, 1000)).toBe(3900)

    // Pasan cuatro días: el lote del 12 caduca y sale de la asignación.
    app.clock.advanceDays(4)
    expect(app.services.inventory.allocationFor(jamonId, 350)).toEqual([{ batchId: late, qty: 350, unitCost: 12000 }])
    expect(() => app.services.inventory.allocationFor(jamonId, 5001)).toThrow(/insuficiente/)
  })

  it('alertas: próximos a caducar (7 días, configurable), caducados, agotados e inventario bajo', () => {
    const receive = (qty: number, expiresAt: string) =>
      app.services.inventory.receive(adminId, { items: [{ productId: jamonId, qty, unitCost: 100, expiresAt }] }).batchIds[0]!
    const in3 = receive(500, '2026-12-12')
    const in7 = receive(500, '2026-12-16')
    receive(500, '2026-12-17') // 8 días: fuera de la alerta
    const today = receive(500, '2026-12-09')

    let alerts = app.services.inventory.alerts(adminId)
    expect(alerts.today).toBe('2026-12-09')
    expect(alerts.expiringSoon.map((a) => a.batchId)).toEqual([today, in3, in7])
    expect(alerts.expiringSoon.find((a) => a.batchId === in3)!.daysToExpire).toBe(3)
    expect(alerts.expired).toHaveLength(0)
    // 2000 g es exactamente el mínimo: «menor o igual» cuenta como inventario bajo.
    expect(alerts.lowStock.map((l) => l.stock)).toEqual([2000])

    app.services.settings.update(app.superadminId, { 'inventory.expiry_alert_days': 10 })
    expect(app.services.inventory.alerts(adminId).expiringSoon).toHaveLength(4)

    app.clock.advanceDays(1)
    alerts = app.services.inventory.alerts(adminId)
    expect(alerts.expired.map((a) => a.batchId)).toEqual([today])

    // Un lote caducado solo sale como merma.
    app.services.inventory.adjust(adminId, { batchId: today, type: 'waste', qty: 500, reason: 'Caducado' })
    alerts = app.services.inventory.alerts(adminId)
    expect(alerts.expired).toHaveLength(0)
    expect(alerts.lowStock.map((l) => l.stock)).toEqual([1500])
  })

  it('RNF-008: la fecha de hoy es la de Ciudad de México, no la UTC', () => {
    // 2026-12-10 03:00 UTC = 2026-12-09 21:00 en Ciudad de México.
    app.clock.set('2026-12-10T03:00:00.000Z')
    expect(app.services.inventory.today()).toBe('2026-12-09')
    const id = app.services.inventory.receive(adminId, {
      items: [{ productId: jamonId, qty: 100, unitCost: 1, expiresAt: '2026-12-09' }]
    }).batchIds[0]
    expect(app.services.inventory.listBatches(adminId, { productId: jamonId })[0]).toMatchObject({ id, isExpired: false })
  })
})

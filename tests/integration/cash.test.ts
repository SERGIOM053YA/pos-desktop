import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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

describe('caja (RF-011)', () => {
  let app: TestApp
  let adminId: number
  let sellerId: number
  let jabonId: number

  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    sellerId = await app.createUser('seller', 'vende1')
    jabonId = app.services.products.create(adminId, { name: 'Jabón', unitId: unitId(app, 'pza'), salePrice: 2500 }).id
    app.services.inventory.receive(adminId, { items: [{ productId: jabonId, qty: 100, unitCost: 1000 }] })
  })
  afterEach(() => app.close())

  it('RN-013: una sola caja abierta; abrir requiere cash.open', async () => {
    expect(app.services.cash.current(sellerId)).toBeNull()
    expect(await codeOf(() => app.services.cash.open(sellerId, { openingAmount: 1000 }))).toBe('FORBIDDEN')
    const reg = app.services.cash.open(adminId, { openingAmount: 50000, notes: 'Turno matutino' })
    expect(reg).toMatchObject({ status: 'open', openingAmount: 50000, openedById: adminId, openingNotes: 'Turno matutino' })
    expect(app.services.cash.current(sellerId)?.id).toBe(reg.id)
    expect(await codeOf(() => app.services.cash.open(app.superadminId, { openingAmount: 0 }))).toBe('CONFLICT')
    expect(await codeOf(() => app.services.cash.open(adminId, { openingAmount: -1 }))).toBe('ZOD')
    // El índice único parcial lo garantiza también en la base.
    expect(() =>
      app.handle.sqlite
        .prepare("INSERT INTO cash_registers (status, opened_by, opened_at, opening_amount) VALUES ('open', ?, 'x', 0)")
        .run(adminId)
    ).toThrow(/UNIQUE/)
  })

  it('efectivo esperado = fondo + efectivo cobrado + entradas − salidas', async () => {
    app.services.cash.open(adminId, { openingAmount: 50000 })
    await app.services.sales.complete(sellerId, { lines: [{ productId: jabonId, qty: 4 }], payments: { cashReceived: 20000, transfers: [] } })
    app.services.cash.addMovement(adminId, { type: 'in', amount: 2000, reason: 'Cambio de billetes' })
    app.services.cash.addMovement(adminId, { type: 'out', amount: 1000, reason: 'Pago de garrafón' })
    const s = app.services.cash.summary(adminId, null)!
    // Se cuenta lo cobrado (10000), no lo recibido (20000).
    expect(s.cashSales).toBe(10000)
    expect(s.expectedCash).toBe(50000 + 10000 + 2000 - 1000)
    expect(s.salesCount).toBe(1)
    expect(s.salesTotal).toBe(10000)
    expect(s.movements.map((m) => [m.type, m.amount])).toEqual([
      ['in', 2000],
      ['out', 1000]
    ])
    expect(auditActions(app)).toEqual(expect.arrayContaining(['cash.opened', 'cash.movement_in', 'cash.movement_out']))
  })

  it('movimientos: exigen permiso, motivo y no dejan la caja en negativo', async () => {
    expect(await codeOf(() => app.services.cash.addMovement(adminId, { type: 'in', amount: 100, reason: 'Sin caja' }))).toBe(
      'NO_OPEN_REGISTER'
    )
    app.services.cash.open(adminId, { openingAmount: 1000 })
    expect(await codeOf(() => app.services.cash.addMovement(sellerId, { type: 'in', amount: 100, reason: 'Prueba' }))).toBe('FORBIDDEN')
    expect(await codeOf(() => app.services.cash.addMovement(adminId, { type: 'out', amount: 100, reason: '' }))).toBe('ZOD')
    expect(await codeOf(() => app.services.cash.addMovement(adminId, { type: 'out', amount: 0, reason: 'Nada' }))).toBe('ZOD')
    expect(await codeOf(() => app.services.cash.addMovement(adminId, { type: 'out', amount: 1001, reason: 'Retiro' }))).toBe('CONFLICT')
    expect(app.services.cash.addMovement(adminId, { type: 'out', amount: 1000, reason: 'Retiro' }).amount).toBe(1000)
  })

  it('corte: diferencia distinta de cero exige observación; después no se vende hasta abrir otra caja', async () => {
    app.services.cash.open(adminId, { openingAmount: 10000 })
    await app.services.sales.complete(sellerId, { lines: [{ productId: jabonId, qty: 2 }], payments: { cashReceived: 5000, transfers: [] } })
    expect(await codeOf(() => app.services.cash.close(sellerId, { countedCash: 15000 }))).toBe('FORBIDDEN')
    expect(await codeOf(() => app.services.cash.close(adminId, { countedCash: 14900 }))).toBe('VALIDATION')
    const closed = app.services.cash.close(adminId, { countedCash: 14900, notes: 'Faltó un peso' })
    expect(closed.register).toMatchObject({
      status: 'closed',
      expectedCash: 15000,
      countedCash: 14900,
      difference: -100,
      closingNotes: 'Faltó un peso',
      totalSales: 5000
    })
    expect(closed.blockers).toEqual([])
    expect(app.services.cash.current(adminId)).toBeNull()
    expect(app.services.cash.summary(adminId, null)).toBeNull()
    expect(app.services.cash.summary(adminId, { cashRegisterId: closed.register.id })!.expectedCash).toBe(15000)
    expect(
      await codeOf(() => app.services.sales.complete(adminId, { lines: [{ productId: jabonId, qty: 1 }], payments: { cashReceived: 2500, transfers: [] } }))
    ).toBe('NO_OPEN_REGISTER')
    expect(await codeOf(() => app.services.cash.close(adminId, { countedCash: 0 }))).toBe('NO_OPEN_REGISTER')
    const next = app.services.cash.open(adminId, { openingAmount: 14900 })
    expect(next.id).not.toBe(closed.register.id)
    expect(app.services.cash.list(adminId, {})).toHaveLength(2)
    expect(await codeOf(() => app.services.cash.list(sellerId, {}))).toBe('FORBIDDEN')
  })

  it('cierre exacto sin observación', () => {
    app.services.cash.open(adminId, { openingAmount: 0 })
    const closed = app.services.cash.close(adminId, { countedCash: 0 })
    expect(closed.register.difference).toBe(0)
  })

  it('la CHECK de la base exige observación cuando hay diferencia', () => {
    const reg = app.services.cash.open(adminId, { openingAmount: 0 })
    expect(() =>
      app.handle.sqlite.prepare("UPDATE cash_registers SET status='closed', difference = 5, closing_notes = '  ' WHERE id = ?").run(reg.id)
    ).toThrow(/CHECK/)
  })
})

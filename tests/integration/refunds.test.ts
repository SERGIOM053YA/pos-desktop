import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CompleteSaleInput } from '@shared/schemas'
import { AppError } from '../../electron/services/errors'
import { planReturn, refundAmount } from '../../electron/services/refund.service'
import { auditActions, createTestApp, DEFAULT_PASSWORD, type TestApp, unitId } from '../helpers/test-app'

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

const ADMIN_AUTH = { username: 'gerente', password: DEFAULT_PASSWORD }

describe('planReturn y refundAmount (RF-015)', () => {
  const consumed = [
    { batchId: 1, qty: 2000 },
    { batchId: 2, qty: 500 }
  ]

  it('devuelve del último lote asignado hacia el primero y no repite unidades', () => {
    expect(planReturn(consumed, 0, 1000)).toEqual([
      { batchId: 2, qty: 500 },
      { batchId: 1, qty: 500 }
    ])
    expect(planReturn(consumed, 1000, 1500)).toEqual([{ batchId: 1, qty: 1500 }])
    expect(planReturn(consumed, 300, 300)).toEqual([
      { batchId: 2, qty: 200 },
      { batchId: 1, qty: 100 }
    ])
    expect(planReturn(consumed, 0, 2500)).toEqual([
      { batchId: 2, qty: 500 },
      { batchId: 1, qty: 2000 }
    ])
  })

  it('rechaza devolver más de lo vendido o cantidades no positivas', () => {
    expect(() => planReturn(consumed, 2000, 501)).toThrow(AppError)
    expect(() => planReturn(consumed, 0, 0)).toThrow(AppError)
    expect(() => planReturn(consumed, -1, 1)).toThrow(AppError)
  })

  it('importe proporcional; la última devolución entrega el saldo exacto', () => {
    expect(refundAmount(1000, 3, 0, 0, 1)).toBe(333)
    expect(refundAmount(1000, 3, 1, 333, 1)).toBe(333)
    expect(refundAmount(1000, 3, 2, 666, 1)).toBe(334)
    expect(refundAmount(45000, 2500, 0, 0, 1000)).toBe(18000)
    expect(refundAmount(45000, 2500, 1000, 18000, 1500)).toBe(27000)
    expect(refundAmount(0, 2, 0, 0, 1)).toBe(0)
    // Nunca más que el saldo, aunque el redondeo empuje hacia arriba.
    expect(refundAmount(5, 10, 0, 4, 5)).toBe(1)
  })
})

describe('cancelaciones y devoluciones (RF-015)', () => {
  let app: TestApp
  let adminId: number
  let sellerId: number
  let seller2Id: number
  let jamonId: number
  let jabonId: number
  let jamonBatches: number[]
  let jabonBatch: number

  const cash = (received: number) => ({ cashReceived: received, transfers: [] })
  const sale = (lines: CompleteSaleInput['lines'], payments: CompleteSaleInput['payments']) => ({ lines, payments }) as CompleteSaleInput
  const batchQty = (id: number) =>
    (app.handle.sqlite.prepare('SELECT qty_available AS q, status FROM inventory_batches WHERE id = ?').get(id) as { q: number; status: string })
  const expected = () => app.services.cash.summary(adminId, null)!.expectedCash
  const movements = (type: string) =>
    app.handle.sqlite
      .prepare('SELECT batch_id AS batchId, qty_delta AS qty, ref_table AS refTable FROM inventory_movements WHERE type = ? ORDER BY id')
      .all(type) as Array<{ batchId: number; qty: number; refTable: string }>

  /** 2.5 kg de jamón ($450) + 2 jabones ($50) = $500, pagado en efectivo. */
  const standardSale = async (userId = sellerId) =>
    (
      await app.services.sales.complete(
        userId,
        sale(
          [
            { productId: jamonId, qty: 2500 },
            { productId: jabonId, qty: 2 }
          ],
          cash(50000)
        )
      )
    ).sale

  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    sellerId = await app.createUser('seller', 'vende1')
    seller2Id = await app.createUser('seller', 'vende2')
    jamonId = app.services.products.create(adminId, {
      name: 'Jamón de pavo',
      unitId: unitId(app, 'kg'),
      salePrice: 18000,
      isPerishable: true
    }).id
    jabonId = app.services.products.create(adminId, { name: 'Jabón de barra', unitId: unitId(app, 'pza'), salePrice: 2500 }).id
    const r = app.services.inventory.receive(adminId, {
      items: [
        { productId: jamonId, qty: 1000, unitCost: 12000, expiresAt: '2026-12-20' },
        { productId: jamonId, qty: 2000, unitCost: 13000, expiresAt: '2026-12-12' },
        { productId: jabonId, qty: 10, unitCost: 1500 }
      ]
    })
    jamonBatches = [r.batchIds[0]!, r.batchIds[1]!]
    jabonBatch = r.batchIds[2]!
    app.services.cash.open(adminId, { openingAmount: 50000 })
  })
  afterEach(() => app.close())

  describe('cancelación', () => {
    it('reingresa a los lotes de origen, saca el efectivo del esperado y queda en auditoría', async () => {
      const s = await standardSale()
      expect(expected()).toBe(100000)
      const cancelled = await app.services.refunds.cancel(adminId, { saleId: s.id, reason: 'Cliente se arrepintió' })
      expect(cancelled.status).toBe('cancelled')
      expect(cancelled.cancelReason).toBe('Cliente se arrepintió')
      expect(cancelled.cancelledByName).toBeTruthy()
      expect(cancelled.cancelledAt).toBe('2026-12-09T18:00:00.000Z')
      expect(batchQty(jamonBatches[0]!)).toEqual({ q: 1000, status: 'active' })
      expect(batchQty(jamonBatches[1]!)).toEqual({ q: 2000, status: 'active' })
      expect(batchQty(jabonBatch).q).toBe(10)
      expect(movements('cancel')).toEqual([
        { batchId: jamonBatches[0], qty: 500, refTable: 'sales' },
        { batchId: jamonBatches[1], qty: 2000, refTable: 'sales' },
        { batchId: jabonBatch, qty: 2, refTable: 'sales' }
      ])
      const summary = app.services.cash.summary(adminId, null)!
      expect(summary.expectedCash).toBe(50000)
      expect(summary.salesCount).toBe(0)
      expect(auditActions(app)).toContain('sale.cancelled')
      expect(await codeOf(() => app.services.refunds.cancel(adminId, { saleId: s.id, reason: 'Otra vez' }))).toBe('CONFLICT')
      // Una venta cancelada no se devuelve.
      expect(
        await codeOf(() =>
          app.services.refunds.refund(adminId, {
            saleId: s.id,
            lines: [{ saleDetailId: s.lines[1]!.id, qty: 1, restock: true }],
            method: 'cash',
            reason: 'Prueba'
          })
        )
      ).toBe('CONFLICT')
    })

    it('sin sales.cancel pide autorización en pantalla; el autorizador queda registrado', async () => {
      const s = await standardSale()
      expect(await codeOf(() => app.services.refunds.cancel(sellerId, { saleId: s.id, reason: 'Error de captura' }))).toBe(
        'AUTHORIZATION_REQUIRED'
      )
      expect(
        await codeOf(() =>
          app.services.refunds.cancel(sellerId, {
            saleId: s.id,
            reason: 'Error de captura',
            authorization: { username: 'vende2', password: DEFAULT_PASSWORD }
          })
        )
      ).toBe('FORBIDDEN')
      expect(
        await codeOf(() =>
          app.services.refunds.cancel(sellerId, { saleId: s.id, reason: 'Error de captura', authorization: { username: 'gerente', password: 'mala1234' } })
        )
      ).toBe('INVALID_CREDENTIALS')
      const done = await app.services.refunds.cancel(sellerId, { saleId: s.id, reason: 'Error de captura', authorization: ADMIN_AUTH })
      expect(done.status).toBe('cancelled')
      const row = app.handle.sqlite
        .prepare(`SELECT user_id AS userId, authorized_by AS authorizedBy FROM audit_logs WHERE action = 'sale.cancelled'`)
        .get() as { userId: number; authorizedBy: number }
      expect(row).toEqual({ userId: sellerId, authorizedBy: adminId })
    })

    it('RN-026: en otra sesión de caja ya no se cancela (se devuelve)', async () => {
      const s = await standardSale()
      app.services.cash.close(adminId, { countedCash: 100000 })
      expect(await codeOf(() => app.services.refunds.cancel(adminId, { saleId: s.id, reason: 'Tarde' }))).toBe('NO_OPEN_REGISTER')
      app.services.cash.open(adminId, { openingAmount: 100000 })
      expect(await codeOf(() => app.services.refunds.cancel(adminId, { saleId: s.id, reason: 'Tarde' }))).toBe('CONFLICT')
    })

    it('rechaza las transferencias pendientes y deja cerrar la caja', async () => {
      const s = (
        await app.services.sales.complete(
          sellerId,
          sale([{ productId: jabonId, qty: 2 }], { cashReceived: null, transfers: [{ amount: 5000, reference: 'ABC123' }] })
        )
      ).sale
      expect(app.services.cash.summary(adminId, null)!.blockers).toHaveLength(1)
      await app.services.refunds.cancel(adminId, { saleId: s.id, reason: 'No llegó la transferencia' })
      expect(app.services.payments.pending(adminId)).toEqual([])
      expect(app.services.sales.get(adminId, { saleId: s.id }).payments[0]!.status).toBe('rejected')
      expect(app.services.cash.summary(adminId, null)!.blockers).toEqual([])
      expect(app.services.cash.close(adminId, { countedCash: 50000 }).register.status).toBe('closed')
    })

    it('no cancela si el efectivo ya salió de la caja', async () => {
      const s = await standardSale()
      app.services.cash.addMovement(adminId, { type: 'out', amount: 80000, reason: 'Depósito al banco' })
      expect(await codeOf(() => app.services.refunds.cancel(adminId, { saleId: s.id, reason: 'Arrepentido' }))).toBe('CONFLICT')
      expect(app.services.sales.get(adminId, { saleId: s.id }).status).toBe('completed')
    })

    it('si el lote de origen ya caducó, la cantidad se registra como merma', async () => {
      const s = await standardSale()
      // El lote que caduca el 12 ya no admite existencia vendible.
      app.clock.set('2026-12-13T18:00:00.000Z')
      await app.services.refunds.cancel(adminId, { saleId: s.id, reason: 'Se canceló tarde' })
      expect(batchQty(jamonBatches[1]!).q).toBe(0)
      expect(batchQty(jamonBatches[0]!).q).toBe(1000)
      expect(movements('waste')).toEqual([{ batchId: jamonBatches[1], qty: -2000, refTable: 'sales' }])
    })

    it('validación: motivo obligatorio y venta inexistente', async () => {
      const s = await standardSale()
      expect(await codeOf(() => app.services.refunds.cancel(adminId, { saleId: s.id, reason: 'x' }))).toBe('ZOD')
      expect(await codeOf(() => app.services.refunds.cancel(adminId, { saleId: 999, reason: 'No existe' }))).toBe('NOT_FOUND')
    })
  })

  describe('devolución', () => {
    it('parcial con reingreso y luego el resto como merma: estados, importes, caja y kárdex', async () => {
      const s = await standardSale()
      const jamonLine = s.lines.find((l) => l.productId === jamonId)!
      const jabonLine = s.lines.find((l) => l.productId === jabonId)!

      const first = await app.services.refunds.refund(adminId, {
        saleId: s.id,
        lines: [{ saleDetailId: jamonLine.id, qty: 1000, restock: true }],
        method: 'cash',
        reason: 'Le sobró jamón'
      })
      expect(first.refund.total).toBe(18000)
      expect(first.refund.items).toEqual([expect.objectContaining({ saleDetailId: jamonLine.id, qty: 1000, amount: 18000, restock: true })])
      expect(first.sale.status).toBe('partially_refunded')
      expect(first.sale.refundedTotal).toBe(18000)
      expect(first.sale.lines.find((l) => l.id === jamonLine.id)).toMatchObject({ qtyRefunded: 1000, refundedAmount: 18000 })
      // Del último lote asignado (500 g del que caduca el 20) hacia el primero.
      expect(batchQty(jamonBatches[0]!).q).toBe(1000)
      expect(batchQty(jamonBatches[1]!)).toEqual({ q: 500, status: 'active' })
      expect(expected()).toBe(100000 - 18000)

      const second = await app.services.refunds.refund(adminId, {
        saleId: s.id,
        lines: [
          { saleDetailId: jamonLine.id, qty: 1500, restock: false },
          { saleDetailId: jabonLine.id, qty: 2, restock: true }
        ],
        method: 'transfer',
        reason: 'Producto en mal estado'
      })
      expect(second.refund.total).toBe(27000 + 5000)
      expect(second.sale.status).toBe('refunded')
      expect(second.sale.refundedTotal).toBe(50000)
      expect(batchQty(jamonBatches[1]!).q).toBe(500)
      expect(batchQty(jabonBatch).q).toBe(10)
      expect(movements('waste')).toEqual([{ batchId: jamonBatches[1], qty: -1500, refTable: 'refunds' }])
      // Por transferencia: no toca el efectivo esperado.
      const summary = app.services.cash.summary(adminId, null)!
      expect(summary.expectedCash).toBe(82000)
      expect(summary.cashRefunds).toBe(18000)
      expect(app.services.refunds.list(adminId, {})).toHaveLength(2)
      expect(auditActions(app).filter((a) => a === 'sale.refunded')).toHaveLength(2)

      expect(
        await codeOf(() =>
          app.services.refunds.refund(adminId, {
            saleId: s.id,
            lines: [{ saleDetailId: jabonLine.id, qty: 1, restock: true }],
            method: 'cash',
            reason: 'Otra'
          })
        )
      ).toBe('CONFLICT')
      expect(await codeOf(() => app.services.refunds.cancel(adminId, { saleId: s.id, reason: 'Ya devuelta' }))).toBe('CONFLICT')
    })

    it('en una sesión posterior, con autorización del administrador', async () => {
      const s = await standardSale()
      const jabonLine = s.lines.find((l) => l.productId === jabonId)!
      app.services.cash.close(adminId, { countedCash: 100000 })
      app.services.cash.open(adminId, { openingAmount: 20000 })
      const input = {
        saleId: s.id,
        lines: [{ saleDetailId: jabonLine.id, qty: 1, restock: true }],
        method: 'cash' as const,
        reason: 'Venía roto'
      }
      expect(await codeOf(() => app.services.refunds.refund(sellerId, input))).toBe('AUTHORIZATION_REQUIRED')
      const r = await app.services.refunds.refund(sellerId, { ...input, authorization: ADMIN_AUTH })
      expect(r.refund.authorizedByName).toBeTruthy()
      expect(r.refund.cashRegisterId).not.toBe(s.cashRegisterId)
      expect(expected()).toBe(20000 - 2500)
      // La sesión original no cambia.
      expect(app.services.cash.summary(adminId, { cashRegisterId: s.cashRegisterId })!.cashRefunds).toBe(0)
    })

    it('límites: más de lo vendido, más efectivo del que hay, línea ajena, repetida o sin importe', async () => {
      const s = await standardSale()
      const jabonLine = s.lines.find((l) => l.productId === jabonId)!
      const base = { saleId: s.id, method: 'cash' as const, reason: 'Prueba de límites' }
      expect(
        await codeOf(() => app.services.refunds.refund(adminId, { ...base, lines: [{ saleDetailId: jabonLine.id, qty: 3, restock: true }] }))
      ).toBe('CONFLICT')
      expect(
        await codeOf(() => app.services.refunds.refund(adminId, { ...base, lines: [{ saleDetailId: 9999, qty: 1, restock: true }] }))
      ).toBe('VALIDATION')
      expect(
        await codeOf(() =>
          app.services.refunds.refund(adminId, {
            ...base,
            lines: [
              { saleDetailId: jabonLine.id, qty: 1, restock: true },
              { saleDetailId: jabonLine.id, qty: 1, restock: true }
            ]
          })
        )
      ).toBe('ZOD')
      app.services.cash.addMovement(adminId, { type: 'out', amount: 99000, reason: 'Depósito' })
      expect(
        await codeOf(() => app.services.refunds.refund(adminId, { ...base, lines: [{ saleDetailId: jabonLine.id, qty: 2, restock: true }] }))
      ).toBe('CONFLICT')
      // Por transferencia sí procede.
      const ok = await app.services.refunds.refund(adminId, {
        ...base,
        method: 'transfer',
        lines: [{ saleDetailId: jabonLine.id, qty: 2, restock: true }]
      })
      expect(ok.refund.total).toBe(5000)
      expect(app.handle.sqlite.prepare('SELECT count(*) AS n FROM refunds').get()).toEqual({ n: 1 })
    })

    it('importe cero (línea regalada al 100 %) no genera devolución', async () => {
      const s = (
        await app.services.sales.complete(
          adminId,
          sale([{ productId: jabonId, qty: 1, discount: { kind: 'percent', value: 10000 } }], cash(0))
        )
      ).sale
      expect(
        await codeOf(() =>
          app.services.refunds.refund(adminId, {
            saleId: s.id,
            lines: [{ saleDetailId: s.lines[0]!.id, qty: 1, restock: true }],
            method: 'cash',
            reason: 'Regalo devuelto'
          })
        )
      ).toBe('VALIDATION')
    })

    it('bloquea con transferencia pendiente o saldo por cobrar', async () => {
      const s = (
        await app.services.sales.complete(
          sellerId,
          sale([{ productId: jabonId, qty: 2 }], { cashReceived: null, transfers: [{ amount: 5000, reference: 'REF1' }] })
        )
      ).sale
      const input = { saleId: s.id, lines: [{ saleDetailId: s.lines[0]!.id, qty: 1, restock: true }], method: 'cash' as const, reason: 'Prueba' }
      expect(await codeOf(() => app.services.refunds.refund(adminId, input))).toBe('CONFLICT')
      app.services.payments.verify(adminId, { paymentId: s.payments[0]!.id, decision: 'reject', reason: 'No llegó' })
      expect(await codeOf(() => app.services.refunds.refund(adminId, input))).toBe('CONFLICT')
    })

    it('si el lote de origen ya caducó, la parte que regresa se divide en reingreso y merma', async () => {
      const s = await standardSale()
      const jamonLine = s.lines.find((l) => l.productId === jamonId)!
      app.clock.set('2026-12-13T18:00:00.000Z')
      const r = await app.services.refunds.refund(adminId, {
        saleId: s.id,
        lines: [{ saleDetailId: jamonLine.id, qty: 1000, restock: true }],
        method: 'cash',
        reason: 'Le sobró'
      })
      // 500 g regresan al lote vigente (caduca el 20) y 500 g del lote caducado van a merma.
      expect(r.refund.items).toEqual([
        expect.objectContaining({ qty: 500, amount: 9000, restock: true }),
        expect.objectContaining({ qty: 500, amount: 9000, restock: false })
      ])
      expect(batchQty(jamonBatches[0]!).q).toBe(1000)
      expect(batchQty(jamonBatches[1]!).q).toBe(0)
    })
  })

  describe('consulta', () => {
    it('busca por folio completo o número; el vendedor solo ve las suyas', async () => {
      const s = await standardSale(seller2Id)
      expect(app.services.refunds.findByFolio(adminId, { folio: 'v-000001' }).id).toBe(s.id)
      expect(app.services.refunds.findByFolio(seller2Id, { folio: '1' }).id).toBe(s.id)
      expect(await codeOf(() => app.services.refunds.findByFolio(sellerId, { folio: 'V-000001' }))).toBe('FORBIDDEN')
      expect(await codeOf(() => app.services.refunds.findByFolio(adminId, { folio: 'V-999999' }))).toBe('NOT_FOUND')
      expect(await codeOf(() => app.services.refunds.findByFolio(adminId, { folio: 'abc' }))).toBe('NOT_FOUND')
    })

    it('lista de devoluciones: vacía sin caja abierta y propia para el vendedor', async () => {
      const s = await standardSale()
      await app.services.refunds.refund(adminId, {
        saleId: s.id,
        lines: [{ saleDetailId: s.lines[1]!.id, qty: 1, restock: true }],
        method: 'cash',
        reason: 'Prueba'
      })
      expect(app.services.refunds.list(sellerId, {})).toEqual([])
      expect(app.services.refunds.list(adminId, { cashRegisterId: s.cashRegisterId })).toHaveLength(1)
      app.services.cash.close(adminId, { countedCash: 97500 })
      expect(app.services.refunds.list(adminId, {})).toEqual([])
    })
  })
})

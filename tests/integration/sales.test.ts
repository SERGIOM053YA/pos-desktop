import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CompleteSaleInput } from '@shared/schemas'
import { AppError } from '../../electron/services/errors'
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

const count = (app: TestApp, table: string) =>
  (app.handle.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n

describe('punto de venta (RF-009, RF-010)', () => {
  let app: TestApp
  let adminId: number
  let sellerId: number
  let jamonId: number
  let jabonId: number
  let jamonBatches: number[]
  let jabonBatch: number

  const cash = (received: number) => ({ cashReceived: received, transfers: [] })
  const sale = (lines: CompleteSaleInput['lines'], payments: CompleteSaleInput['payments'], extra: Partial<CompleteSaleInput> = {}) =>
    ({ lines, payments, ...extra }) as CompleteSaleInput
  const batchQty = (id: number) =>
    (app.handle.sqlite.prepare('SELECT qty_available AS q FROM inventory_batches WHERE id = ?').get(id) as { q: number }).q

  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    sellerId = await app.createUser('seller', 'vende1')
    jamonId = app.services.products.create(adminId, {
      name: 'Jamón de pavo',
      unitId: unitId(app, 'kg'),
      salePrice: 18000,
      wholesalePrice: 16000,
      isPerishable: true
    }).id
    jabonId = app.services.products.create(adminId, {
      name: 'Jabón de barra',
      unitId: unitId(app, 'pza'),
      salePrice: 2500,
      wholesalePrice: 2000,
      barcodes: [{ code: '7501000111015', type: 'EAN13' }]
    }).id
    const r = app.services.inventory.receive(adminId, {
      items: [
        { productId: jamonId, qty: 1000, unitCost: 12000, expiresAt: '2026-12-20' },
        { productId: jamonId, qty: 2000, unitCost: 13000, expiresAt: '2026-12-12' },
        { productId: jabonId, qty: 10, unitCost: 1500 }
      ]
    })
    jamonBatches = [r.batchIds[0]!, r.batchIds[1]!]
    jabonBatch = r.batchIds[2]!
  })
  afterEach(() => app.close())

  describe('sin caja abierta', () => {
    it('RN-020: no se vende ni se aparta sin sesión de caja', async () => {
      expect(await codeOf(() => app.services.sales.complete(adminId, sale([{ productId: jabonId, qty: 1 }], cash(5000))))).toBe(
        'NO_OPEN_REGISTER'
      )
      expect(await codeOf(() => app.services.sales.hold(adminId, { lines: [{ productId: jabonId, qty: 1 }] }))).toBe('NO_OPEN_REGISTER')
      expect(app.services.sales.listHeld(adminId)).toEqual([])
      expect(app.services.sales.list(adminId, {})).toEqual([])
    })
  })

  describe('con caja abierta', () => {
    beforeEach(() => {
      app.services.cash.open(adminId, { openingAmount: 50000 })
    })

    it('venta en efectivo: folio, cambio, lotes FEFO, costo real, movimientos y auditoría en una transacción', async () => {
      const r = await app.services.sales.complete(
        sellerId,
        sale(
          [
            { productId: jamonId, qty: 2500 },
            { productId: jabonId, qty: 2 }
          ],
          cash(100000)
        )
      )
      // 2.5 kg × $180 = $450; 2 × $25 = $50
      expect(r.sale.folio).toBe('V-000001')
      expect(r.sale.total).toBe(50000)
      expect(r.change).toBe(50000)
      expect(r.sale.status).toBe('completed')
      expect(r.sale.balanceDue).toBe(0)
      expect(r.sale.collected).toBe(50000)
      // FEFO: primero el lote que caduca el 12 (2000 g), luego 500 g del que caduca el 20.
      expect(batchQty(jamonBatches[1]!)).toBe(0)
      expect(batchQty(jamonBatches[0]!)).toBe(500)
      expect(batchQty(jabonBatch)).toBe(8)
      const consumed = app.handle.sqlite
        .prepare('SELECT batch_id AS batchId, qty, unit_cost AS unitCost, cost_amount AS cost FROM sale_detail_batches ORDER BY id')
        .all()
      expect(consumed).toEqual([
        { batchId: jamonBatches[1], qty: 2000, unitCost: 13000, cost: 26000 },
        { batchId: jamonBatches[0], qty: 500, unitCost: 12000, cost: 6000 },
        { batchId: jabonBatch, qty: 2, unitCost: 1500, cost: 3000 }
      ])
      const status = app.handle.sqlite.prepare('SELECT status FROM inventory_batches WHERE id = ?').get(jamonBatches[1]) as {
        status: string
      }
      expect(status.status).toBe('depleted')
      const movements = app.services.inventory.movements(adminId, { productId: jamonId }).filter((m) => m.type === 'sale')
      expect(movements.map((m) => m.qtyDelta).sort()).toEqual([-2000, -500])
      expect(auditActions(app)).toContain('sale.completed')
      const payment = r.sale.payments[0]!
      expect(payment).toMatchObject({ method: 'cash', amount: 50000, receivedAmount: 100000, changeAmount: 50000, status: 'confirmed' })
      const second = await app.services.sales.complete(sellerId, sale([{ productId: jabonId, qty: 1 }], cash(2500)))
      expect(second.sale.folio).toBe('V-000002')
    })

    it('RN-019: los lotes caducados no se venden', async () => {
      app.clock.advanceDays(4) // 13 de diciembre: el lote del 12 ya caducó
      expect(
        await codeOf(() => app.services.sales.complete(adminId, sale([{ productId: jamonId, qty: 1500 }], cash(100000))))
      ).toBe('INSUFFICIENT_STOCK')
      const r = await app.services.sales.complete(adminId, sale([{ productId: jamonId, qty: 1000 }], cash(18000)))
      expect(r.sale.total).toBe(18000)
      expect(batchQty(jamonBatches[1]!)).toBe(2000)
      expect(batchQty(jamonBatches[0]!)).toBe(0)
    })

    it('RNF-003: si una línea falla no queda nada y el folio no se consume', async () => {
      const before = { sales: count(app, 'sales'), audit: count(app, 'audit_logs'), movements: count(app, 'inventory_movements') }
      try {
        await app.services.sales.complete(
          adminId,
          sale(
            [
              { productId: jabonId, qty: 5 },
              { productId: jabonId, qty: 6 }
            ],
            cash(100000)
          )
        )
        expect.unreachable()
      } catch (e) {
        expect((e as AppError).code).toBe('INSUFFICIENT_STOCK')
        expect((e as AppError).message).toContain('Jabón de barra')
      }
      expect(count(app, 'sales')).toBe(before.sales)
      expect(count(app, 'sale_details')).toBe(0)
      expect(count(app, 'payments')).toBe(0)
      expect(count(app, 'inventory_movements')).toBe(before.movements)
      expect(count(app, 'audit_logs')).toBe(before.audit)
      expect(batchQty(jabonBatch)).toBe(10)
      expect(app.services.ctx.repos.sequences.current('sale')).toBe(0)
      const ok = await app.services.sales.complete(adminId, sale([{ productId: jabonId, qty: 1 }], cash(2500)))
      expect(ok.sale.folio).toBe('V-000001')
    })

    it('RNF-003: un fallo al final (auditoría) revierte venta, lotes, pagos y folio', async () => {
      const original = app.services.audit.log.bind(app.services.audit)
      app.services.audit.log = (entry) => {
        if (entry.action === 'sale.completed') throw new Error('disco lleno')
        return original(entry)
      }
      await expect(app.services.sales.complete(adminId, sale([{ productId: jabonId, qty: 3 }], cash(10000)))).rejects.toThrow(
        'disco lleno'
      )
      app.services.audit.log = original
      expect(count(app, 'sales')).toBe(0)
      expect(count(app, 'payments')).toBe(0)
      expect(count(app, 'sale_detail_batches')).toBe(0)
      expect(batchQty(jabonBatch)).toBe(10)
      expect(app.services.ctx.repos.sequences.current('sale')).toBe(0)
    })

    it('valida pagos: efectivo insuficiente, sin pago y producto inactivo', async () => {
      expect(await codeOf(() => app.services.sales.complete(adminId, sale([{ productId: jabonId, qty: 1 }], cash(2499))))).toBe(
        'VALIDATION'
      )
      expect(
        await codeOf(() => app.services.sales.complete(adminId, sale([{ productId: jabonId, qty: 1 }], { cashReceived: null, transfers: [] })))
      ).toBe('VALIDATION')
      expect(await codeOf(() => app.services.sales.complete(adminId, sale([], cash(1))))).toBe('ZOD')
      expect(await codeOf(() => app.services.sales.complete(adminId, sale([{ productId: jabonId, qty: 0 }], cash(1))))).toBe('ZOD')
      app.services.products.setActive(adminId, { productId: jabonId, active: false })
      expect(await codeOf(() => app.services.sales.complete(adminId, sale([{ productId: jabonId, qty: 1 }], cash(2500))))).toBe(
        'VALIDATION'
      )
      expect(count(app, 'sales')).toBe(0)
    })

    it('el precio sale del catálogo en el Main Process, no de la interfaz', async () => {
      const r = await app.services.sales.complete(adminId, {
        lines: [{ productId: jabonId, qty: 1, unitPrice: 1 } as never],
        payments: cash(2500)
      })
      expect(r.sale.total).toBe(2500)
      expect(r.sale.lines[0]!.unitPrice).toBe(2500)
    })

    describe('mayoreo y descuentos (RN-010, RN-023)', () => {
      it('el vendedor necesita autorización para mayoreo; con credenciales de un administrador procede', async () => {
        const input = sale([{ productId: jabonId, qty: 4, priceType: 'wholesale' }], cash(8000))
        try {
          await app.services.sales.complete(sellerId, input)
          expect.unreachable()
        } catch (e) {
          expect((e as AppError).code).toBe('AUTHORIZATION_REQUIRED')
          expect((e as AppError).fields).toEqual({ permissions: 'sales.wholesale' })
        }
        expect(
          await codeOf(() => app.services.sales.complete(sellerId, { ...input, authorization: { username: 'gerente', password: 'mala1234' } }))
        ).toBe('INVALID_CREDENTIALS')
        // Las propias credenciales del vendedor no le dan el permiso.
        expect(
          await codeOf(() => app.services.sales.complete(sellerId, { ...input, authorization: { username: 'vende1', password: DEFAULT_PASSWORD } }))
        ).toBe('FORBIDDEN')
        const r = await app.services.sales.complete(sellerId, {
          ...input,
          authorization: { username: 'gerente', password: DEFAULT_PASSWORD }
        })
        expect(r.sale.total).toBe(8000)
        expect(r.sale.lines[0]).toMatchObject({ priceType: 'wholesale', unitPrice: 2000 })
        expect(r.sale.authorizedByName).toContain('admin')
        const log = app.handle.sqlite
          .prepare(`SELECT user_id AS userId, authorized_by AS authorizedBy FROM audit_logs WHERE action = 'sale.completed'`)
          .get()
        expect(log).toEqual({ userId: sellerId, authorizedBy: adminId })
      })

      it('el administrador usa mayoreo sin autorización; un producto sin precio de mayoreo se rechaza', async () => {
        const r = await app.services.sales.complete(adminId, sale([{ productId: jabonId, qty: 1, priceType: 'wholesale' }], cash(2000)))
        expect(r.sale.total).toBe(2000)
        app.services.products.update(adminId, { productId: jabonId, wholesalePrice: null })
        expect(
          await codeOf(() => app.services.sales.complete(adminId, sale([{ productId: jabonId, qty: 1, priceType: 'wholesale' }], cash(2500))))
        ).toBe('VALIDATION')
      })

      it('descuento dentro del límite del vendedor (5 %) procede; arriba del límite requiere autorización', async () => {
        const ok = await app.services.sales.complete(
          sellerId,
          sale([{ productId: jabonId, qty: 4, discount: { kind: 'percent', value: 500 } }], cash(9500))
        )
        expect(ok.sale.total).toBe(9500)
        expect(ok.sale.discountTotal).toBe(500)
        // Descuento de venta de 6 % repartido en la línea: supera el límite.
        expect(
          await codeOf(() =>
            app.services.sales.complete(sellerId, sale([{ productId: jabonId, qty: 2 }], cash(5000), { saleDiscount: { kind: 'percent', value: 600 } }))
          )
        ).toBe('AUTHORIZATION_REQUIRED')
        // Línea al 3 % + venta al 3 %: en total 5.91 % de la línea → también requiere autorización.
        expect(
          await codeOf(() =>
            app.services.sales.complete(
              sellerId,
              sale([{ productId: jabonId, qty: 2, discount: { kind: 'percent', value: 300 } }], cash(5000), {
                saleDiscount: { kind: 'percent', value: 300 }
              })
            )
          )
        ).toBe('AUTHORIZATION_REQUIRED')
        const authorized = await app.services.sales.complete(sellerId, {
          ...sale([{ productId: jabonId, qty: 2 }], cash(5000), { saleDiscount: { kind: 'amount', value: 1000 } }),
          authorization: { username: 'dueno', password: 'Secreta123' }
        })
        expect(authorized.sale.total).toBe(4000)
        expect(authorized.change).toBe(1000)
      })

      it('el límite de descuento se configura por rol', async () => {
        app.services.settings.update(app.superadminId, {
          'sales.discount_limit_bp': { superadmin: 10000, admin: 10000, seller: 1000 }
        })
        const r = await app.services.sales.complete(
          sellerId,
          sale([{ productId: jabonId, qty: 1 }], cash(2250), { saleDiscount: { kind: 'percent', value: 1000 } })
        )
        expect(r.sale.total).toBe(2250)
      })

      it('un descuento mayor que el importe se rechaza', async () => {
        expect(
          await codeOf(() =>
            app.services.sales.complete(adminId, sale([{ productId: jabonId, qty: 1, discount: { kind: 'amount', value: 2501 } }], cash(0)))
          )
        ).toBe('VALIDATION')
      })

      it('venta al 100 % de descuento con autorización no lleva pagos', async () => {
        const r = await app.services.sales.complete(
          adminId,
          sale([{ productId: jabonId, qty: 1 }], { cashReceived: null, transfers: [] }, { saleDiscount: { kind: 'percent', value: 10000 } })
        )
        expect(r.sale.total).toBe(0)
        expect(r.sale.payments).toEqual([])
      })
    })

    describe('transferencias y pagos combinados (RF-010)', () => {
      it('combinado: transferencia pendiente + efectivo; la pendiente no cuenta como cobrada y bloquea el cierre', async () => {
        const r = await app.services.sales.complete(sellerId, {
          lines: [{ productId: jabonId, qty: 4 }],
          payments: { cashReceived: 5000, transfers: [{ amount: 6000, reference: 'SPEI 123' }] }
        })
        expect(r.change).toBe(1000)
        expect(r.sale.paid).toBe(10000)
        expect(r.sale.collected).toBe(4000)
        expect(r.sale.hasPendingTransfer).toBe(true)
        const transfer = r.sale.payments.find((p) => p.method === 'transfer')!
        expect(transfer).toMatchObject({ status: 'pending', bankReference: 'SPEI 123', amount: 6000 })
        const summary = app.services.cash.summary(adminId, null)!
        expect(summary.cashSales).toBe(4000)
        expect(summary.pendingTransfers).toBe(6000)
        expect(summary.confirmedTransfers).toBe(0)
        expect(summary.blockers).toEqual(['1 transferencia(s) sin verificar'])
        expect(await codeOf(() => app.services.cash.close(adminId, { countedCash: 54000 }))).toBe('CONFLICT')

        expect(app.services.payments.pending(adminId)).toHaveLength(1)
        expect(await codeOf(() => app.services.payments.verify(sellerId, { paymentId: transfer.id, decision: 'confirm' }))).toBe('FORBIDDEN')
        const verified = app.services.payments.verify(adminId, { paymentId: transfer.id, decision: 'confirm' })
        expect(verified).toMatchObject({ status: 'confirmed', verifiedByName: expect.any(String) })
        expect(await codeOf(() => app.services.payments.verify(adminId, { paymentId: transfer.id, decision: 'reject', reason: 'otra' }))).toBe(
          'CONFLICT'
        )
        const closed = app.services.cash.close(adminId, { countedCash: 54000 })
        expect(closed.register).toMatchObject({ status: 'closed', expectedCash: 54000, difference: 0, confirmedTransfers: 6000, totalSales: 10000 })
        expect(auditActions(app)).toEqual(expect.arrayContaining(['payment.transfer_confirmed', 'cash.closed']))
      })

      it('transferencia rechazada deja saldo por cobrar; se cobra en efectivo y entonces se puede cerrar', async () => {
        const r = await app.services.sales.complete(adminId, {
          lines: [{ productId: jabonId, qty: 2 }],
          payments: { cashReceived: null, transfers: [{ amount: 5000, reference: 'REF-9' }] }
        })
        const transfer = r.sale.payments[0]!
        expect(await codeOf(() => app.services.payments.verify(adminId, { paymentId: transfer.id, decision: 'reject' }))).toBe('ZOD')
        app.services.payments.verify(adminId, { paymentId: transfer.id, decision: 'reject', reason: 'No llegó al banco' })
        const after = app.services.sales.get(adminId, { saleId: r.sale.id })
        expect(after.balanceDue).toBe(5000)
        expect(app.services.cash.summary(adminId, null)!.blockers).toEqual(['1 venta(s) con saldo por cobrar'])
        expect(
          await codeOf(() => app.services.sales.collectBalance(adminId, { saleId: r.sale.id, payments: { cashReceived: 4000, transfers: [] } }))
        ).toBe('VALIDATION')
        const paid = app.services.sales.collectBalance(adminId, { saleId: r.sale.id, payments: { cashReceived: 10000, transfers: [] } })
        expect(paid.change).toBe(5000)
        expect(paid.sale.balanceDue).toBe(0)
        expect(await codeOf(() => app.services.sales.collectBalance(adminId, { saleId: r.sale.id, payments: { cashReceived: 1, transfers: [] } }))).toBe(
          'CONFLICT'
        )
        const summary = app.services.cash.summary(adminId, null)!
        expect(summary.cashSales).toBe(5000)
        expect(summary.blockers).toEqual([])
      })

      it('confirmar en el momento requiere payments.verify', async () => {
        const input = {
          lines: [{ productId: jabonId, qty: 1 }],
          payments: { cashReceived: null, transfers: [{ amount: 2500, reference: 'X1', confirmNow: true }] }
        }
        expect(await codeOf(() => app.services.sales.complete(sellerId, input))).toBe('FORBIDDEN')
        expect(count(app, 'sales')).toBe(0)
        const r = await app.services.sales.complete(adminId, input)
        expect(r.sale.payments[0]).toMatchObject({ status: 'confirmed' })
        expect(r.sale.collected).toBe(2500)
      })

      it('transferencias de más se rechazan', async () => {
        expect(
          await codeOf(() =>
            app.services.sales.complete(adminId, {
              lines: [{ productId: jabonId, qty: 1 }],
              payments: { cashReceived: null, transfers: [{ amount: 2600, reference: 'X' }] }
            })
          )
        ).toBe('VALIDATION')
      })
    })

    describe('ventas en espera (RF-009)', () => {
      it('apartar, listar, retomar y confirmar convierte el borrador en venta con folio', async () => {
        const held = app.services.sales.hold(sellerId, {
          lines: [
            { productId: jabonId, qty: 2, discount: { kind: 'amount', value: 100 } },
            { productId: jamonId, qty: 250 }
          ],
          saleDiscount: { kind: 'amount', value: 200 }
        })
        expect(held.total).toBe(5000 - 100 + 4500 - 200)
        expect(held.saleDiscount).toBe(200)
        expect(held.lines).toEqual([
          expect.objectContaining({ productId: jabonId, qty: 2, discountAmount: 100 }),
          expect.objectContaining({ productId: jamonId, qty: 250, discountAmount: 0 })
        ])
        // Apartar no toca inventario ni consume folio.
        expect(batchQty(jabonBatch)).toBe(10)
        expect(app.services.ctx.repos.sequences.current('sale')).toBe(0)
        expect(app.services.sales.listHeld(adminId)).toHaveLength(1)
        expect(app.services.cash.summary(adminId, null)!.blockers).toEqual(['1 venta(s) en espera'])

        const r = await app.services.sales.complete(adminId, {
          heldSaleId: held.id,
          lines: [{ productId: jabonId, qty: 3 }],
          payments: cash(7500)
        })
        expect(r.sale.id).toBe(held.id)
        expect(r.sale.folio).toBe('V-000001')
        expect(r.sale.lines).toHaveLength(1)
        expect(app.services.sales.listHeld(adminId)).toEqual([])
        expect(count(app, 'sales')).toBe(1)
      })

      it('volver a apartar reemplaza el borrador; descartar lo borra', () => {
        const held = app.services.sales.hold(sellerId, { lines: [{ productId: jabonId, qty: 1 }] })
        const again = app.services.sales.hold(sellerId, { heldSaleId: held.id, lines: [{ productId: jabonId, qty: 5 }] })
        expect(again.id).toBe(held.id)
        expect(again.total).toBe(12500)
        expect(count(app, 'sale_details')).toBe(1)
        app.services.sales.discardHeld(sellerId, { saleId: held.id })
        expect(count(app, 'sales')).toBe(0)
        expect(auditActions(app)).toEqual(expect.arrayContaining(['sale.held', 'sale.held_discarded']))
      })

      it('una venta confirmada no se puede descartar como borrador', async () => {
        const r = await app.services.sales.complete(adminId, sale([{ productId: jabonId, qty: 1 }], cash(2500)))
        expect(await codeOf(() => app.services.sales.discardHeld(adminId, { saleId: r.sale.id }))).toBe('NOT_FOUND')
        expect(await codeOf(() => app.services.sales.hold(adminId, { heldSaleId: r.sale.id, lines: [{ productId: jabonId, qty: 1 }] }))).toBe(
          'NOT_FOUND'
        )
        expect(count(app, 'sale_details')).toBe(1)
      })
    })

    describe('consulta y tickets', () => {
      it('el vendedor ve solo sus ventas; el administrador ve todas', async () => {
        const mine = await app.services.sales.complete(sellerId, sale([{ productId: jabonId, qty: 1 }], cash(2500)))
        const other = await app.services.sales.complete(adminId, sale([{ productId: jabonId, qty: 1 }], cash(2500)))
        expect(app.services.sales.list(sellerId, {}).map((s) => s.id)).toEqual([mine.sale.id])
        expect(app.services.sales.list(adminId, {}).map((s) => s.id)).toEqual([other.sale.id, mine.sale.id])
        expect(await codeOf(() => app.services.sales.get(sellerId, { saleId: other.sale.id }))).toBe('FORBIDDEN')
        expect(await codeOf(() => app.services.tickets.build(sellerId, { saleId: other.sale.id }, false))).toBe('FORBIDDEN')
      })

      it('ticket con datos del negocio, hora local, cambio y reimpresión auditada', async () => {
        app.services.settings.update(app.superadminId, {
          'business.info': { name: 'Abarrotes Lupita', address: 'Centro', phone: '5551234', taxId: '', ticketFooter: 'Vuelva pronto' }
        })
        const r = await app.services.sales.complete(sellerId, sale([{ productId: jamonId, qty: 350 }], cash(10000)))
        const t = app.services.tickets.build(sellerId, { saleId: r.sale.id }, false)
        expect(t).toMatchObject({
          folio: 'V-000001',
          total: 6300,
          change: 3700,
          cashReceived: 10000,
          widthMm: 80,
          business: expect.objectContaining({ name: 'Abarrotes Lupita', footer: 'Vuelva pronto' })
        })
        // 18:00 UTC = 12:00 en Ciudad de México.
        expect(t.dateText).toContain('12:00')
        expect(t.lines[0]).toMatchObject({ qtyText: '0.35 kg', unitPriceText: '$180.00/kg', total: 6300 })
        expect(auditActions(app)).not.toContain('sale.ticket_reprinted')
        app.services.tickets.build(sellerId, { saleId: r.sale.id }, true)
        expect(auditActions(app)).toContain('sale.ticket_reprinted')
      })
    })

    it('RNF-001: escanear y confirmar una venta con 20,000 productos en catálogo', async () => {
      const insert = app.handle.sqlite.prepare(
        "INSERT INTO products (internal_code, name, unit_id, sale_price, created_at, updated_at) VALUES (?, ?, 1, 100, 'a', 'a')"
      )
      app.handle.transaction(() => {
        for (let i = 0; i < 20000; i++) insert.run(`S-${i}`, `producto ${i}`)
      })
      const start = performance.now()
      const found = app.services.products.findByCode(sellerId, { code: '7501000111015' })!
      expect(performance.now() - start).toBeLessThan(200)
      const saleStart = performance.now()
      await app.services.sales.complete(sellerId, sale([{ productId: found.id, qty: 1 }], cash(2500)))
      expect(performance.now() - saleStart).toBeLessThan(200)
    })
  })
})

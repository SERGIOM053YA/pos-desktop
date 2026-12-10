import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { PaymentDto, SaleDto } from '@shared/types'
import { AppError } from '../../electron/services/errors'
import { auditActions, createTestApp, type TestApp, unitId } from '../helpers/test-app'

/** N4: ramas de settings.service.ts y ticket.service.ts que no tenían prueba propia. */

async function errorOf(fn: () => unknown): Promise<AppError | 'OK'> {
  try {
    await fn()
    return 'OK'
  } catch (e) {
    if (e instanceof AppError) return e
    throw e
  }
}

const storeRaw = (app: TestApp, key: string, raw: string) =>
  app.handle.sqlite
    .prepare("INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, 'x') ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, raw)

describe('N4: SettingsService', () => {
  let app: TestApp
  beforeEach(async () => {
    app = await createTestApp()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    app.close()
  })

  it('get: sin fila en la base devuelve el valor por defecto', () => {
    app.handle.sqlite.prepare("DELETE FROM app_settings WHERE key = 'ticket.width_mm'").run()
    expect(app.services.settings.get('ticket.width_mm')).toBe(80)
  })

  it('get: JSON válido que no cumple el esquema cae al valor por defecto', () => {
    storeRaw(app, 'ticket.width_mm', '57')
    expect(app.services.settings.get('ticket.width_mm')).toBe(DEFAULT_SETTINGS['ticket.width_mm'])
    storeRaw(app, 'app.timezone', '"Marte/Olympus"')
    expect(app.services.settings.get('app.timezone')).toBe('America/Mexico_City')
  })

  it('get: un valor que ni siquiera es JSON cae al valor por defecto', () => {
    vi.spyOn(app.services.ctx.repos.settings, 'get').mockReturnValue('{roto')
    expect(app.services.settings.get('auth.lock_minutes')).toBe(DEFAULT_SETTINGS['auth.lock_minutes'])
  })

  it('get: un valor guardado y válido se devuelve tal cual', () => {
    storeRaw(app, 'ticket.width_mm', '58')
    expect(app.services.settings.get('ticket.width_mm')).toBe(58)
  })

  it('update: una clave desconocida se rechaza sin escribir nada', async () => {
    const before = auditActions(app).length
    const e = await errorOf(() => app.services.settings.update(app.superadminId, { 'ticket.width_mm': 58, 'no.existe': 1 }))
    expect(e).toMatchObject({ code: 'VALIDATION', message: 'Configuración desconocida: no.existe' })
    expect(app.services.settings.get('ticket.width_mm')).toBe(80)
    expect(auditActions(app)).toHaveLength(before)
  })

  it('update: un valor inválido se rechaza con el detalle del campo', async () => {
    const e = await errorOf(() => app.services.settings.update(app.superadminId, { 'auth.lock_minutes': 0 }))
    expect(e).toMatchObject({ code: 'VALIDATION', message: 'Valor inválido para auth.lock_minutes' })
    expect((e as AppError).fields).toEqual({ 'auth.lock_minutes': expect.any(String) })
  })

  it('update: una zona horaria desconocida se rechaza (rompería tickets y fechas)', async () => {
    const e = await errorOf(() => app.services.settings.update(app.superadminId, { 'app.timezone': 'Marte/Olympus' }))
    expect(e).toMatchObject({ code: 'VALIDATION', fields: { 'app.timezone': 'Zona horaria desconocida' } })
    expect(app.services.settings.get('app.timezone')).toBe('America/Mexico_City')
  })

  it('update: guardar el mismo valor no escribe ni audita; un cambio real sí', () => {
    const before = auditActions(app).length
    const same = app.services.settings.update(app.superadminId, { 'ticket.width_mm': 80 })
    expect(same['ticket.width_mm']).toBe(80)
    expect(auditActions(app)).toHaveLength(before)
    app.services.settings.update(app.superadminId, { 'ticket.width_mm': 58, 'auth.lock_minutes': 15 })
    expect(auditActions(app).slice(before)).toEqual(['settings.updated'])
  })

  it('update: sin permiso settings.manage se rechaza', async () => {
    const sellerId = await app.createUser('seller', 'vende1')
    expect(await errorOf(() => app.services.settings.update(sellerId, { 'ticket.width_mm': 58 }))).toMatchObject({ code: 'FORBIDDEN' })
  })
})

describe('N4: TicketService', () => {
  let app: TestApp
  let sellerId: number
  let productId: number

  beforeEach(async () => {
    app = await createTestApp()
    sellerId = await app.createUser('seller', 'vende1')
    productId = app.services.products.create(app.superadminId, { name: 'Jabón', unitId: unitId(app, 'pza'), salePrice: 2500 }).id
    app.services.inventory.receive(app.superadminId, { items: [{ productId, qty: 10, unitCost: 1500 }] })
    app.services.cash.open(app.superadminId, { openingAmount: 0 })
  })
  afterEach(() => app.close())

  it('una venta en espera no tiene ticket', async () => {
    const held = app.services.sales.hold(sellerId, { lines: [{ productId, qty: 1 }] })
    expect(await errorOf(() => app.services.tickets.build(sellerId, { saleId: held.id }, false))).toMatchObject({ code: 'CONFLICT' })
  })

  it('pago solo por transferencia: sin efectivo recibido, etiqueta con estado y referencia', async () => {
    const r = await app.services.sales.complete(sellerId, {
      lines: [{ productId, qty: 1 }],
      payments: { cashReceived: null, transfers: [{ amount: 2500, reference: 'SPEI 77' }] }
    })
    const t = app.services.tickets.build(sellerId, { saleId: r.sale.id }, false)
    expect(t.cashReceived).toBeNull()
    expect(t.change).toBe(0)
    expect(t.payments).toEqual([{ label: 'Transferencia (pendiente)', amount: 2500, detail: 'Ref. SPEI 77' }])
    // Sin nombre de negocio configurado se imprime el nombre del sistema.
    expect(t.business.name).toBe('POS Desktop')
    expect(t.isReprint).toBe(false)
  })

  describe('toTicket con datos límite', () => {
    const payment = (p: Partial<PaymentDto>): PaymentDto => ({
      id: 1,
      saleId: 1,
      saleFolio: 'V-000001',
      method: 'cash',
      amount: 100,
      receivedAmount: null,
      changeAmount: null,
      bankReference: null,
      transferAt: null,
      status: 'confirmed',
      registeredByName: 'x',
      verifiedByName: null,
      verifiedAt: null,
      createdAt: '2026-12-09T18:00:00.000Z',
      ...p
    })
    const sale = (payments: PaymentDto[], extra: Partial<SaleDto> = {}): SaleDto => ({
      id: 1,
      folio: 'V-000001',
      status: 'completed',
      cashRegisterId: 1,
      userId: 1,
      userName: 'Cajero',
      subtotal: 100,
      discountTotal: 0,
      total: 100,
      paid: 100,
      collected: 100,
      balanceDue: 0,
      hasPendingTransfer: false,
      itemCount: 0,
      createdAt: '2026-12-09T18:00:00.000Z',
      completedAt: null,
      authorizedByName: null,
      lines: [],
      payments,
      cancelledAt: null,
      cancelledByName: null,
      cancelReason: null,
      refundedTotal: 0,
      refunds: [],
      ...extra
    })

    it('sin fecha de cierre usa la de creación; efectivo sin montos registrados cuenta como cero', () => {
      const t = app.services.tickets.toTicket(sale([payment({ method: 'cash' })]), true)
      expect(t.dateText).toContain('12:00')
      expect(t.cashReceived).toBe(0)
      expect(t.change).toBe(0)
      expect(t.payments).toEqual([{ label: 'Efectivo', amount: 100, detail: null }])
      expect(t.isReprint).toBe(true)
    })

    it('con fecha de cierre imprime la hora del cobro, no la de creación (venta apartada y cobrada después)', () => {
      // Creada 18:00 UTC (12:00 CDMX), cobrada 20:30 UTC (14:30 CDMX).
      const t = app.services.tickets.toTicket(sale([payment({})], { completedAt: '2026-12-09T20:30:00.000Z' }), false)
      expect(t.dateText).toContain('14:30')
      expect(t.dateText).not.toContain('12:00')
    })

    it('transferencias confirmada, rechazada, sin referencia y con estado no previsto', () => {
      const t = app.services.tickets.toTicket(
        sale([
          payment({ method: 'transfer', status: 'confirmed', bankReference: 'A1' }),
          payment({ method: 'transfer', status: 'rejected', bankReference: null }),
          payment({ method: 'transfer', status: 'otro' as PaymentDto['status'], bankReference: 'B2' })
        ]),
        false
      )
      expect(t.payments.map((p) => [p.label, p.detail])).toEqual([
        ['Transferencia (confirmada)', 'Ref. A1'],
        ['Transferencia (rechazada)', 'Ref. '],
        ['Transferencia (otro)', 'Ref. B2']
      ])
      expect(t.cashReceived).toBeNull()
    })
  })
})

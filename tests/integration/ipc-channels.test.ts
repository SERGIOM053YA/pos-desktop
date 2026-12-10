import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IPC } from '@shared/ipc'
import type { Result } from '@shared/result'
import { allHandlers, registerIpc } from '../../electron/ipc'
import { createInvoker, type IpcDeps, type Logger } from '../../electron/ipc/handler'
import { PrintTimeoutError } from '../../electron/printing/print-timeout'
import type { TicketPrinter } from '../../electron/printing/ticket-printer'
import { SessionManager } from '../../electron/session'
import { createTestApp, SUPERADMIN, type TestApp, unitId } from '../helpers/test-app'

/**
 * TEST-001: la capa IPC entra en la medición de cobertura. Se recorre cada canal con una sesión de
 * Superadmin como lo haría el Renderer y se verifica que todos devuelvan un Result y nunca lancen.
 */
function renderer(app: TestApp, printer?: TicketPrinter) {
  const errors: string[] = []
  const logger: Logger = { info: () => {}, error: (m) => errors.push(m) }
  const session = new SessionManager(app.clock, () => app.services.settings.get('auth.idle_timeout_minutes'))
  const deps: IpcDeps = { services: app.services, session, logger, printer }
  const invoke = createInvoker(deps)
  const handlers = new Map(allHandlers(deps).map((d) => [d.channel, invoke(d)]))
  const call = async <T = unknown>(channel: string, input?: unknown) => (await handlers.get(channel)!(input)) as Result<T>
  const ok = async <T = unknown>(channel: string, input?: unknown): Promise<T> => {
    const r = await call<T>(channel, input)
    if (!r.ok) throw new Error(`${channel}: ${r.code} ${r.message}`)
    return r.data
  }
  return { call, ok, errors, deps }
}

describe('canales IPC de catálogo, inventario, usuarios, caja, ventas y tickets', () => {
  let app: TestApp
  beforeEach(async () => {
    app = await createTestApp()
  })
  afterEach(() => app.close())

  it('flujo completo por IPC: catálogo → entrada → caja → venta → ticket → corte', async () => {
    const printed: string[] = []
    const r = renderer(app, {
      print: async (html) => {
        printed.push(html)
      },
      list: async () => [{ name: 'EPSON', displayName: 'Epson TM' }]
    })
    await r.ok(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })

    expect((await r.ok<unknown[]>(IPC.catalog.units)).length).toBeGreaterThan(0)
    const cat = await r.ok<{ id: number }>(IPC.catalog.createCategory, { name: 'Bebidas' })
    await r.ok(IPC.catalog.updateCategory, { categoryId: cat.id, name: 'Bebidas frías' })
    expect(await r.ok<unknown[]>(IPC.catalog.categories, { includeInactive: true })).toHaveLength(1)
    expect(await r.ok<unknown[]>(IPC.catalog.categories)).toHaveLength(1)

    const product = await r.ok<{ id: number; barcodes: Array<{ id: number }> }>(IPC.products.create, {
      name: 'Agua 1 L',
      unitId: unitId(app, 'pza'),
      categoryId: cat.id,
      salePrice: 1500,
      barcodes: [{ code: '4006381333931', type: 'EAN13' }]
    })
    await r.ok(IPC.products.update, { productId: product.id, name: 'Agua natural 1 L' })
    const withCode = await r.ok<{ barcodes: Array<{ id: number }> }>(IPC.products.generateBarcode, { productId: product.id })
    await r.ok(IPC.products.setPrimaryBarcode, { barcodeId: withCode.barcodes.at(-1)!.id })
    await r.ok(IPC.products.addBarcode, { productId: product.id, code: '5901234123457', type: 'EAN13' })
    await r.ok(IPC.products.removeBarcode, { barcodeId: product.barcodes[0]!.id })
    expect(await r.ok<{ id: number } | null>(IPC.products.findByCode, { code: '5901234123457' })).toMatchObject({ id: product.id })
    expect(await r.ok(IPC.products.get, { productId: product.id })).toMatchObject({ name: 'Agua natural 1 L' })
    expect(await r.ok(IPC.products.search, { query: 'agua' })).toMatchObject({ total: 1 })

    const receipt = await r.ok<{ batchIds: number[] }>(IPC.inventory.receive, { items: [{ productId: product.id, qty: 20, unitCost: 800 }] })
    await r.ok(IPC.inventory.adjust, { batchId: receipt.batchIds[0], type: 'adjust_out', qty: 1, reason: 'Conteo' })
    expect(await r.ok<unknown[]>(IPC.inventory.batches, { productId: product.id })).toHaveLength(1)
    expect(await r.ok(IPC.inventory.alerts)).toMatchObject({ today: '2026-12-09' })
    expect((await r.ok<unknown[]>(IPC.inventory.movements, { productId: product.id })).length).toBe(2)
    expect(await r.ok<unknown[]>(IPC.inventory.receipts, {})).toHaveLength(1)
    expect(await r.ok(IPC.settings.get)).toMatchObject({ 'app.timezone': 'America/Mexico_City' })
    await r.ok(IPC.settings.update, { 'inventory.expiry_alert_days': 10 })

    const seller = await r.ok<{ id: number }>(IPC.users.create, {
      username: 'vende1',
      fullName: 'Vendedora Uno',
      roleKey: 'seller',
      temporaryPassword: 'Temporal123'
    })
    await r.ok(IPC.users.update, { userId: seller.id, fullName: 'Vendedora Primera' })
    await r.ok(IPC.users.resetPassword, { userId: seller.id, temporaryPassword: 'OtraTemp12' })
    await r.ok(IPC.users.unlock, { userId: seller.id })
    await r.ok(IPC.users.setActive, { userId: seller.id, active: false })
    expect((await r.ok<unknown[]>(IPC.users.list)).length).toBe(2)
    expect((await r.ok<unknown[]>(IPC.roles.list)).length).toBe(3)
    expect((await r.ok<unknown[]>(IPC.roles.permissions)).length).toBeGreaterThan(0)
    await r.ok(IPC.roles.setPermissions, { roleKey: 'seller', permissionKeys: ['sales.create', 'products.view'] })

    expect(await r.ok(IPC.cash.current)).toBeNull()
    const register = await r.ok<{ id: number }>(IPC.cash.open, { openingAmount: 10000 })
    await r.ok(IPC.cash.movement, { type: 'in', amount: 500, reason: 'Cambio adicional' })

    const held = await r.ok<{ id: number }>(IPC.sales.hold, { lines: [{ productId: product.id, qty: 1 }] })
    expect(await r.ok<unknown[]>(IPC.sales.held)).toHaveLength(1)
    await r.ok(IPC.sales.discardHeld, { saleId: held.id, reason: 'Cliente se fue' })

    const done = await r.ok<{ sale: { id: number } }>(IPC.sales.complete, {
      lines: [{ productId: product.id, qty: 2 }],
      payments: { cashReceived: 5000, transfers: [] }
    })
    expect(await r.ok(IPC.sales.get, { saleId: done.sale.id })).toMatchObject({ id: done.sale.id })
    expect(await r.ok<unknown[]>(IPC.sales.list, {})).toHaveLength(1)
    expect(await r.ok<unknown[]>(IPC.payments.pending)).toEqual([])

    expect(await r.ok(IPC.tickets.preview, { saleId: done.sale.id })).toMatchObject({ html: expect.stringContaining('Agua') })
    expect(await r.ok(IPC.tickets.print, { saleId: done.sale.id })).toBeNull()
    expect(await r.ok(IPC.tickets.print, { saleId: done.sale.id, reprint: true })).toBeNull()
    expect(printed).toHaveLength(2)
    expect(await r.ok(IPC.tickets.printers)).toEqual([{ name: 'EPSON', displayName: 'Epson TM' }])

    // Sprint 3: búsqueda por folio, devolución parcial y cancelación.
    const found = await r.ok<{ id: number; lines: Array<{ id: number }> }>(IPC.sales.findByFolio, { folio: 'V-000001' })
    expect(found.id).toBe(done.sale.id)
    const refund = await r.ok<{ refund: { total: number }; sale: { status: string } }>(IPC.sales.refund, {
      saleId: found.id,
      lines: [{ saleDetailId: found.lines[0]!.id, qty: 1, restock: true }],
      method: 'cash',
      reason: 'Botella abierta'
    })
    expect(refund).toMatchObject({ refund: { total: 1500 }, sale: { status: 'partially_refunded' } })
    expect(await r.ok<unknown[]>(IPC.sales.refunds, {})).toHaveLength(1)
    const second = await r.ok<{ sale: { id: number } }>(IPC.sales.complete, {
      lines: [{ productId: product.id, qty: 1 }],
      payments: { cashReceived: 1500, transfers: [] }
    })
    expect(await r.ok(IPC.sales.cancel, { saleId: second.sale.id, reason: 'Error de captura' })).toMatchObject({ status: 'cancelled' })

    expect(await r.ok(IPC.cash.summary, { cashRegisterId: register.id })).toMatchObject({ register: { id: register.id } })
    const closed = await r.ok<{ register: { status: string } }>(IPC.cash.close, { countedCash: 12000 })
    expect(closed.register.status).toBe('closed')
    expect(await r.ok<unknown[]>(IPC.cash.list, {})).toHaveLength(1)
    expect(r.errors).toEqual([])
  })

  it('BE-002 por IPC: si la impresora no responde, la venta queda y se informa PRINT_FAILED', async () => {
    const r = renderer(app, {
      print: async () => {
        throw new PrintTimeoutError(20_000)
      },
      list: async () => []
    })
    await r.ok(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    const product = await r.ok<{ id: number }>(IPC.products.create, { name: 'Pan', unitId: unitId(app, 'pza'), salePrice: 500 })
    await r.ok(IPC.inventory.receive, { items: [{ productId: product.id, qty: 5, unitCost: 300 }] })
    await r.ok(IPC.cash.open, { openingAmount: 0 })
    const done = await r.ok<{ sale: { id: number } }>(IPC.sales.complete, {
      lines: [{ productId: product.id, qty: 1 }],
      payments: { cashReceived: 500, transfers: [] }
    })
    expect(await r.call(IPC.tickets.print, { saleId: done.sale.id })).toMatchObject({ ok: false, code: 'PRINT_FAILED' })
    expect(await r.ok(IPC.sales.get, { saleId: done.sale.id })).toMatchObject({ status: 'completed' })
    expect(r.errors).toHaveLength(1)
  })

  it('sin impresora configurada en Main: PRINT_FAILED y lista de impresoras vacía', async () => {
    const r = renderer(app)
    await r.ok(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    expect(await r.ok(IPC.tickets.printers)).toEqual([])
    expect(await r.call(IPC.tickets.print, { saleId: 1 })).toMatchObject({ ok: false })
  })

  it('registerIpc: registra cada canal una vez y rechaza remitentes no confiables', async () => {
    const r = renderer(app)
    const registered = new Map<string, (event: unknown, input: unknown) => unknown>()
    const fakeIpcMain = {
      handle: (channel: string, fn: (event: unknown, input: unknown) => unknown) => registered.set(channel, fn)
    }
    let trusted = false
    registerIpc(fakeIpcMain as never, r.deps, () => trusted)
    expect(registered.size).toBe(allHandlers(r.deps).length)
    expect(await registered.get(IPC.setup.status)!({}, undefined)).toEqual({ ok: false, code: 'FORBIDDEN', message: 'Origen no permitido' })
    expect(r.errors).toEqual([`[${IPC.setup.status}] llamada rechazada de un origen no confiable`])
    trusted = true
    expect(await registered.get(IPC.setup.status)!({}, undefined)).toEqual({ ok: true, data: { required: false } })
  })
})

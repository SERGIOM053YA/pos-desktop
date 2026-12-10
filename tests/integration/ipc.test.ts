import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IPC } from '@shared/ipc'
import type { Result } from '@shared/result'
import { allHandlers } from '../../electron/ipc'
import { createInvoker, toFail, type IpcDeps, type Logger } from '../../electron/ipc/handler'
import { SessionManager } from '../../electron/session'
import { createTestApp, DEFAULT_PASSWORD, SUPERADMIN, type TestApp } from '../helpers/test-app'

/** Simula al Renderer: solo puede llamar canales por nombre, como el Preload. */
function createFakeRenderer(app: TestApp) {
  const errors: string[] = []
  const logger: Logger = { info: () => {}, error: (m) => errors.push(m) }
  const session = new SessionManager(app.clock, () => app.services.settings.get('auth.idle_timeout_minutes'))
  const deps: IpcDeps = { services: app.services, session, logger }
  const invoke = createInvoker(deps)
  const handlers = new Map(allHandlers(deps).map((d) => [d.channel, invoke(d)]))
  const call = async <T = unknown>(channel: string, input?: unknown) => {
    const run = handlers.get(channel)
    if (!run) throw new Error(`Canal no registrado: ${channel}`)
    return (await run(input)) as Result<T>
  }
  return { call, session, errors }
}

describe('capa IPC', () => {
  let app: TestApp
  let r: ReturnType<typeof createFakeRenderer>
  beforeEach(async () => {
    app = await createTestApp()
    r = createFakeRenderer(app)
  })
  afterEach(() => app.close())

  it('todos los canales del Preload tienen handler y no hay duplicados', () => {
    const channels = Object.values(IPC).flatMap((g) => Object.values(g))
    const session = new SessionManager(app.clock, () => 30)
    const registered = allHandlers({ services: app.services, session, logger: { info() {}, error() {} } }).map((h) => h.channel)
    expect(new Set(registered).size).toBe(registered.length)
    expect([...registered].sort()).toEqual([...channels].sort())
  })

  it('sin sesión, los canales protegidos responden UNAUTHENTICATED', async () => {
    expect(await r.call(IPC.users.list)).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' })
    expect(await r.call(IPC.auth.session)).toEqual({ ok: true, data: null })
    expect(await r.call(IPC.setup.status)).toEqual({ ok: true, data: { required: false } })
  })

  it('el Renderer no puede suplantar a otro usuario enviando un user_id', async () => {
    await app.createUser('seller', 'vende1')
    await r.call(IPC.auth.login, { username: 'vende1', password: DEFAULT_PASSWORD })
    await r.call(IPC.auth.changePassword, { currentPassword: DEFAULT_PASSWORD, newPassword: 'Vendedor99' })
    // Aunque mande el id del Superadmin, la identidad sale de la sesión en Main.
    const res = await r.call(IPC.users.list, { userId: app.superadminId, actorId: app.superadminId })
    expect(res).toMatchObject({ ok: false, code: 'FORBIDDEN' })
  })

  it('CA-003: acción sin permiso por IPC directo se rechaza en Main', async () => {
    await app.createUser('seller', 'vende1')
    await r.call(IPC.auth.login, { username: 'vende1', password: DEFAULT_PASSWORD })
    await r.call(IPC.auth.changePassword, { currentPassword: DEFAULT_PASSWORD, newPassword: 'Vendedor99' })
    const res = await r.call(IPC.products.create, { name: 'Pirata', unitId: 1, salePrice: 1 })
    expect(res).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(await r.call(IPC.roles.setPermissions, { roleKey: 'seller', permissionKeys: ['inventory.adjust'] })).toMatchObject({
      ok: false,
      code: 'FORBIDDEN'
    })
  })

  it('con cambio de contraseña pendiente solo se permite cambiarla o salir', async () => {
    await app.createUser('admin', 'gerente')
    const login = await r.call(IPC.auth.login, { username: 'gerente', password: DEFAULT_PASSWORD })
    expect(login).toMatchObject({ ok: true, data: { mustChangePassword: true } })
    expect(await r.call(IPC.products.search, {})).toMatchObject({ ok: false, code: 'PASSWORD_CHANGE_REQUIRED' })
    expect(await r.call(IPC.auth.changePassword, { currentPassword: DEFAULT_PASSWORD, newPassword: 'Gerente2026' })).toMatchObject({
      ok: true
    })
    expect(await r.call(IPC.products.search, {})).toMatchObject({ ok: true, data: { total: 0 } })
  })

  it('cierra la sesión tras 30 minutos de inactividad y lo audita', async () => {
    await r.call(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    app.clock.advanceMinutes(29)
    expect(await r.call(IPC.auth.ping)).toMatchObject({ ok: true })
    app.clock.advanceMinutes(29)
    expect(await r.call(IPC.users.list)).toMatchObject({ ok: true }) // la actividad reinicia el contador
    app.clock.advanceMinutes(31)
    expect(await r.call(IPC.users.list)).toMatchObject({ ok: false, code: 'SESSION_EXPIRED' })
    expect(await r.call(IPC.users.list)).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' })
    const actions = app.handle.sqlite.prepare("SELECT action FROM audit_logs WHERE action LIKE 'auth.logout%'").all()
    expect(actions).toEqual([{ action: 'auth.logout_idle' }])
  })

  it('un usuario desactivado pierde la sesión en su siguiente llamada', async () => {
    const id = await app.createUser('seller', 'vende1')
    await r.call(IPC.auth.login, { username: 'vende1', password: DEFAULT_PASSWORD })
    app.services.users.setActive(app.superadminId, { userId: id, active: false })
    expect(await r.call(IPC.auth.ping)).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' })
    expect(r.session.peek()).toBeNull()
  })

  it('errores de validación devuelven campos y nunca excepciones crudas', async () => {
    await r.call(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    const res = await r.call(IPC.products.create, { name: 'X', unitId: 1, salePrice: -5 })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.code).toBe('VALIDATION')
      expect(Object.keys(res.fields ?? {})).toEqual(expect.arrayContaining(['name', 'salePrice']))
    }
    expect(await r.call(IPC.products.get, 'no-es-objeto')).toMatchObject({ ok: false, code: 'VALIDATION' })
  })

  it('un error inesperado se reporta como INTERNAL sin detalles y queda en la bitácora', () => {
    const errors: string[] = []
    const result = toFail(new Error('SQLITE_IOERR: disco lleno en C:\\ruta\\secreta'), { info() {}, error: (m) => errors.push(m) }, 'x:y')
    expect(result).toEqual({ ok: false, code: 'INTERNAL', message: 'Ocurrió un error inesperado. La operación no se guardó.' })
    expect(errors).toHaveLength(1)
  })

  it('logout termina la sesión y lo audita', async () => {
    await r.call(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    expect(await r.call(IPC.auth.session)).toMatchObject({ ok: true, data: { username: 'dueno' } })
    await r.call(IPC.auth.logout)
    expect(await r.call(IPC.auth.session)).toEqual({ ok: true, data: null })
    expect(await r.call(IPC.users.list)).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' })
  })

  it('login fallido no abre sesión', async () => {
    const res = await r.call(IPC.auth.login, { username: 'dueno', password: 'Equivocada1' })
    expect(res).toMatchObject({ ok: false, code: 'INVALID_CREDENTIALS' })
    expect(r.session.peek()).toBeNull()
  })

  it('flujo completo por IPC: categoría, producto, entrada y alertas', async () => {
    await r.call(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    const units = await r.call<Array<{ id: number; code: string }>>(IPC.catalog.units)
    const kg = units.ok ? units.data.find((u) => u.code === 'kg')!.id : 0
    const cat = await r.call<{ id: number }>(IPC.catalog.createCategory, { name: 'Salchichonería' })
    const product = await r.call<{ id: number }>(IPC.products.create, {
      name: 'Queso panela',
      unitId: kg,
      categoryId: cat.ok ? cat.data.id : null,
      salePrice: 14000,
      isPerishable: true,
      minStock: 1000,
      generateInternalBarcode: true
    })
    expect(product.ok).toBe(true)
    const productId = product.ok ? product.data.id : 0
    const receipt = await r.call(IPC.inventory.receive, {
      items: [{ productId, qty: 3500, unitCost: 9000, expiresAt: '2026-12-14' }]
    })
    expect(receipt).toMatchObject({ ok: true, data: { folio: 'E-000001' } })
    const alerts = await r.call<{ expiringSoon: unknown[] }>(IPC.inventory.alerts)
    expect(alerts.ok && alerts.data.expiringSoon).toHaveLength(1)
    const search = await r.call<{ items: Array<{ stock: number }> }>(IPC.products.search, { query: 'panela' })
    expect(search.ok && search.data.items[0]!.stock).toBe(3500)
  })
})

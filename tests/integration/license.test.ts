import { generateKeyPairSync } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IPC, type IpcChannel } from '@shared/ipc'
import type { Result } from '@shared/result'
import type { LicenseStatus } from '@shared/types'
import { allHandlers } from '../../electron/ipc'
import { createInvoker, type IpcDeps, type Logger } from '../../electron/ipc/handler'
import { CHANNEL_LICENSE_POLICY, licensePolicy } from '../../electron/ipc/license-policy'
import { FixedClock } from '../../electron/lib/time'
import { CLOCK_TOLERANCE_MS, GRACE_DAYS, LicenseService, ROLLBACK_LIMIT_MS, TRIAL_DAYS, WARNING_DAYS } from '../../electron/services/license.service'
import type { TokenType } from '../../electron/services/license-token'
import { newLicenseId, signLicense } from '../../tools/license-signer'
import { formatMachineId } from '../../electron/services/machine-id'
import { SessionManager } from '../../electron/session'
import { makeTempDir, removeTempDir } from '../helpers/temp-dir'
import { createTestApp, SUPERADMIN, type TestApp, unitId } from '../helpers/test-app'

/**
 * Bloque 4C: licenciamiento de punta a punta con un par Ed25519 real generado en memoria. El modo solo
 * lectura se prueba por la capa IPC real (createInvoker), como lo llamaría la ventana, o un atacante.
 */
const START = '2026-12-09T18:00:00.000Z'
const DAY = 24 * 60 * 60 * 1000
const MACHINE = formatMachineId('win:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
const OTHER_MACHINE = formatMachineId('win:11111111-2222-4333-8444-555555555555')

const keys = (() => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return { publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }
})()

function issue(type: TokenType, issuedAt: string, days: number | null, machineId = MACHINE): string {
  return signLicense(
    {
      v: 1,
      id: newLicenseId(),
      type,
      machineId,
      customer: 'Tienda de prueba',
      issuedAt,
      expiresAt: days === null ? null : new Date(Date.parse(issuedAt) + days * DAY).toISOString()
    },
    keys.privatePem
  )
}

let dir: string
let app: TestApp | null = null

beforeEach(() => {
  dir = makeTempDir('pos-license-')
})
afterEach(() => {
  app?.close()
  app = null
  removeTempDir(dir)
})

async function boot(mirror = true): Promise<TestApp> {
  app = await createTestApp(
    { license: { machineId: MACHINE, publicKeyPem: keys.publicPem, mirrorFile: mirror ? join(dir, 'license-state.json') : null } },
    new FixedClock(START)
  )
  return app
}

function ipc(a: TestApp) {
  const errors: string[] = []
  const logger: Logger = { info: () => {}, error: (m) => errors.push(m) }
  const session = new SessionManager(a.clock, () => 480)
  const deps: IpcDeps = { services: a.services, session, logger, system: { pickBackupFile: async () => null, restartAfterRestore: () => {}, saveTextFile: async () => null } }
  const invoke = createInvoker(deps)
  const handlers = new Map(allHandlers(deps).map((d) => [d.channel, invoke(d)]))
  const call = async <T = unknown>(channel: string, input?: unknown) => (await handlers.get(channel)!(input)) as Result<T>
  const ok = async <T = unknown>(channel: string, input?: unknown): Promise<T> => {
    const r = await call<T>(channel, input)
    if (!r.ok) throw new Error(`${channel}: ${r.code} ${r.message}`)
    return r.data
  }
  return { call, ok, errors, handlers }
}

async function loggedIn(a: TestApp) {
  const r = ipc(a)
  await r.ok(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
  return r
}

/** Prepara un producto con existencia y una caja abierta (con licencia vigente). */
async function prepareShop(r: Awaited<ReturnType<typeof loggedIn>>, a: TestApp) {
  const product = await r.ok<{ id: number }>(IPC.products.create, { name: 'Agua 1 L', unitId: unitId(a, 'pza'), salePrice: 1500 })
  await r.ok(IPC.inventory.receive, { items: [{ productId: product.id, qty: 50, unitCost: 800 }] })
  await r.ok(IPC.cash.open, { openingAmount: 10000 })
  return product
}

const sale = (productId: number) => ({ lines: [{ productId, qty: 1 }], payments: { cashReceived: 1500, transfers: [] } })

/** Avanza el reloj día por día (como un equipo real que se usa diario, sin retrocesos). */
async function liveDays(a: TestApp, r: Awaited<ReturnType<typeof loggedIn>>, days: number) {
  for (let i = 0; i < days; i++) {
    a.clock.advanceDays(1)
    await r.ok(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
  }
}

describe('clasificación de canales (license-policy.ts)', () => {
  it('cada canal IPC registrado tiene política; lo desconocido es escritura', async () => {
    const a = await boot(false)
    const r = ipc(a)
    const all = Object.values(IPC).flatMap((g) => Object.values(g)) as IpcChannel[]
    expect(new Set([...r.handlers.keys()])).toEqual(new Set(all))
    expect(Object.keys(CHANNEL_LICENSE_POLICY).sort()).toEqual([...all].sort())
    expect(licensePolicy('canal:inventado')).toBe('write')
    expect(licensePolicy('__proto__')).toBe('write')
    expect(licensePolicy('constructor')).toBe('write')
    // Las escrituras operativas que exige la regla comercial están clasificadas como escritura.
    for (const ch of [
      IPC.sales.complete,
      IPC.sales.cancel,
      IPC.sales.refund,
      IPC.sales.hold,
      IPC.cash.open,
      IPC.cash.movement,
      IPC.products.create,
      IPC.products.update,
      IPC.inventory.receive,
      IPC.inventory.adjust,
      IPC.users.create,
      IPC.users.update,
      IPC.roles.setPermissions
    ]) {
      expect(licensePolicy(ch), ch).toBe('write')
    }
    for (const ch of [IPC.license.status, IPC.license.activate, IPC.auth.login]) expect(licensePolicy(ch)).toBe('always')
    for (const ch of [IPC.reports.sales, IPC.audit.list, IPC.backups.create, IPC.backups.restore, IPC.cloud.upload]) expect(licensePolicy(ch)).toBe('read')
  })
})

describe('prueba de 30 días', () => {
  it('se inicia sola en el primer arranque, atada a la huella y a la fecha, con copia en userData', async () => {
    const a = await boot()
    a.services.license.initialize()
    const status = a.services.license.status()
    expect(status).toMatchObject({ type: 'trial', state: 'active', writable: true, machineId: MACHINE, daysLeft: TRIAL_DAYS, warning: false })
    const row = a.handle.sqlite.prepare('SELECT trial_machine_id AS m, trial_started_at AS s FROM license_state').get() as { m: string; s: string }
    expect(row.m).toBe(MACHINE)
    expect(Date.parse(row.s)).toBeLessThanOrEqual(Date.parse(START))
    const mirror = JSON.parse(readFileSync(join(dir, 'license-state.json'), 'utf8'))
    expect(mirror).toMatchObject({ v: 1, machineId: MACHINE, trialStartedAt: row.s })
  })

  it('al vencer, Main rechaza ventas y escrituras con LICENSE_READ_ONLY, pero permite reportes, auditoría, respaldos y activación', async () => {
    const a = await boot()
    const r = await loggedIn(a)
    const product = await prepareShop(r, a)
    await r.ok(IPC.sales.complete, sale(product.id))

    await liveDays(a, r, TRIAL_DAYS - 7)
    let status = await r.ok<LicenseStatus>(IPC.license.status)
    expect(status).toMatchObject({ state: 'active', warning: true, daysLeft: 7 })
    await liveDays(a, r, 7)
    status = await r.ok<LicenseStatus>(IPC.license.status)
    expect(status).toMatchObject({ type: 'trial', state: 'read_only', writable: false, daysLeft: 0 })

    // Escrituras operativas: bloqueadas en Main aunque se llame al canal directamente.
    const blocked = await r.call(IPC.sales.complete, sale(product.id))
    expect(blocked).toMatchObject({ ok: false, code: 'LICENSE_READ_ONLY' })
    for (const [channel, input] of [
      [IPC.cash.movement, { type: 'in', amount: 100, reason: 'x' }],
      [IPC.products.create, { name: 'Nuevo', unitId: unitId(a, 'pza'), salePrice: 100 }],
      [IPC.inventory.receive, { items: [{ productId: product.id, qty: 1, unitCost: 1 }] }],
      [IPC.users.create, { username: 'nuevo1', fullName: 'Nuevo', roleKey: 'seller', temporaryPassword: 'Temporal123' }],
      [IPC.sales.cancel, { saleId: 1, reason: 'x' }],
      [IPC.sales.refund, { saleId: 1, lines: [], method: 'cash', reason: 'x' }]
    ] as const) {
      expect(await r.call(channel, input), channel).toMatchObject({ ok: false, code: 'LICENSE_READ_ONLY' })
    }
    const salesCount = () => (a.handle.sqlite.prepare("SELECT count(*) AS n FROM sales WHERE status = 'completed'").get() as { n: number }).n
    expect(salesCount()).toBe(1)

    // Lectura: iniciar sesión, consultar ventas, reportes, auditoría, respaldos.
    await r.ok(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    expect(await r.ok<unknown[]>(IPC.sales.list, {})).toHaveLength(1)
    expect(await r.ok(IPC.reports.sales, { from: '2026-12-01', to: '2027-02-01' })).toBeTruthy()
    expect((await r.ok<{ items: unknown[] }>(IPC.audit.list, {})).items.length).toBeGreaterThan(0)
    const backupsDir = join(dir, 'respaldos')
    a.services.settings.update(a.superadminId, { 'backups.directory': backupsDir })
    expect(await r.ok(IPC.backups.create)).toMatchObject({ trigger: 'manual', integrityOk: true })
    // Cerrar (cortar) la caja abierta sí se permite para cuadrar el turno.
    expect(await r.ok(IPC.cash.close, { countedCash: 11500 })).toMatchObject({ register: { status: 'closed' } })

    // Activación offline: una licencia mensual firmada para esta huella reabre la operación al instante.
    const now = a.clock.now().toISOString()
    const activated = await r.ok<LicenseStatus>(IPC.license.activate, { token: issue('monthly', now, 30) })
    expect(activated).toMatchObject({ type: 'monthly', state: 'active', writable: true, daysLeft: 30, customer: 'Tienda de prueba' })
    await r.ok(IPC.cash.open, { openingAmount: 5000 })
    await r.ok(IPC.sales.complete, sale(product.id))
    expect(salesCount()).toBe(2)
    expect(r.errors).toEqual([])
  })

  it('borrar la fila de licencia o la copia de userData no reinicia la prueba', async () => {
    const a = await boot()
    const r = await loggedIn(a)
    await liveDays(a, r, TRIAL_DAYS + 1)
    expect(a.services.license.status().state).toBe('read_only')
    // Reinicio simple 1: borrar la fila de la base (la copia en userData conserva el inicio).
    a.handle.sqlite.prepare('DELETE FROM license_state').run()
    expect(a.services.license.status()).toMatchObject({ state: 'read_only', type: 'trial' })
    // Reinicio simple 2: borrar fila y copia: el primer registro de auditoría (solo inserción) fija el inicio.
    a.handle.sqlite.prepare('DELETE FROM license_state').run()
    writeFileSync(join(dir, 'license-state.json'), 'basura')
    const fresh = await createTestAppSameDb(a)
    expect(fresh.status().state).toBe('read_only')
  })
})

/** Otro LicenseService sobre la misma base (simula reiniciar la app), sin copia en userData. */
async function createTestAppSameDb(a: TestApp) {
  const { LicenseService } = await import('../../electron/services/license.service')
  return new LicenseService(a.services.ctx, a.services.access, a.services.audit, { machineId: MACHINE, publicKeyPem: keys.publicPem, mirrorFile: null })
}

describe('licencias firmadas', () => {
  it('owner_permanent no vence; monthly y annual tienen 5 días de gracia y luego solo lectura', async () => {
    const a = await boot()
    const r = await loggedIn(a)
    const product = await prepareShop(r, a)

    await r.ok(IPC.license.activate, { token: issue('owner_permanent', START, null) })
    await liveDays(a, r, 400)
    expect(await r.ok(IPC.license.status)).toMatchObject({ type: 'owner_permanent', state: 'active', daysLeft: null, expiresAt: null, warning: false })
    await r.ok(IPC.sales.complete, sale(product.id))

    for (const [type, days] of [
      ['monthly', 30],
      ['annual', 365]
    ] as const) {
      const a2 = await createTestApp({ license: { machineId: MACHINE, publicKeyPem: keys.publicPem, mirrorFile: null } }, new FixedClock(START))
      try {
        const r2 = await loggedIn(a2)
        const p2 = await prepareShop(r2, a2)
        await r2.ok(IPC.license.activate, { token: issue(type, START, days) })
        await liveDays(a2, r2, days - 1)
        expect(await r2.ok(IPC.license.status)).toMatchObject({ type, state: 'active', daysLeft: 1, warning: true })
        await liveDays(a2, r2, 1)
        let status = await r2.ok<LicenseStatus>(IPC.license.status)
        expect(status).toMatchObject({ type, state: 'grace', writable: true, daysLeft: GRACE_DAYS, warning: true })
        await r2.ok(IPC.sales.complete, sale(p2.id))
        await liveDays(a2, r2, GRACE_DAYS - 1)
        expect(await r2.ok(IPC.license.status)).toMatchObject({ state: 'grace', daysLeft: 1 })
        await liveDays(a2, r2, 1)
        status = await r2.ok<LicenseStatus>(IPC.license.status)
        expect(status).toMatchObject({ type, state: 'read_only', writable: false })
        expect(await r2.call(IPC.sales.complete, sale(p2.id))).toMatchObject({ ok: false, code: 'LICENSE_READ_ONLY' })
      } finally {
        a2.close()
      }
    }
  })

  it('rechaza claves alteradas, de otro equipo, vencidas o emitidas en el futuro; exige settings.manage', async () => {
    const a = await boot()
    const r = await loggedIn(a)
    const token = issue('annual', START, 365)
    const flipped = token.slice(0, 20) + (token[20] === 'A' ? 'B' : 'A') + token.slice(21)
    expect(await r.call(IPC.license.activate, { token: flipped })).toMatchObject({ ok: false, code: 'LICENSE_INVALID' })
    expect(await r.call(IPC.license.activate, { token: issue('annual', START, 365, OTHER_MACHINE) })).toMatchObject({
      ok: false,
      code: 'LICENSE_INVALID',
      message: expect.stringContaining('otro equipo')
    })
    const old = new Date(Date.parse(START) - 60 * DAY).toISOString()
    expect(await r.call(IPC.license.activate, { token: issue('monthly', old, 30) })).toMatchObject({ ok: false, code: 'LICENSE_INVALID', message: expect.stringContaining('venció') })
    const future = new Date(Date.parse(START) + 2 * DAY).toISOString()
    expect(await r.call(IPC.license.activate, { token: issue('monthly', future, 30) })).toMatchObject({ ok: false, code: 'LICENSE_INVALID' })
    expect(await r.call(IPC.license.activate, { token: 'corto' })).toMatchObject({ ok: false, code: 'VALIDATION' })

    const sellerId = await a.createUser('seller', 'vende1', 'Temporal123')
    a.services.ctx.repos.users.findById(sellerId)
    expect(() => a.services.license.activate(sellerId, { token })).toThrow(/permiso/)
    // Ninguna de las claves rechazadas quedó guardada.
    expect(a.services.license.status().type).toBe('trial')
  })

  it('una clave guardada que alguien edita en la base (o en la copia) deja de valer', async () => {
    const a = await boot()
    const r = await loggedIn(a)
    await r.ok(IPC.license.activate, { token: issue('monthly', START, 30) })
    const stored = (a.handle.sqlite.prepare('SELECT license_token AS t FROM license_state').get() as { t: string }).t
    const [prefix, body, sig] = stored.split('.') as [string, string, string]
    const forgedBody = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), expiresAt: '2099-01-01T00:00:00.000Z' })).toString('base64url')
    a.handle.sqlite.prepare('UPDATE license_state SET license_token = ?').run(`${prefix}.${forgedBody}.${sig}`)
    writeFileSync(join(dir, 'license-state.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, 'license-state.json'), 'utf8')), licenseToken: `${prefix}.${forgedBody}.${sig}` }))
    const restarted = await createTestAppSameDb(a)
    expect(restarted.status()).toMatchObject({ type: 'trial', message: expect.stringContaining('no es válida') })
  })

  it('si la base se restaura a una anterior sin licencia, la copia en userData la conserva', async () => {
    const a = await boot()
    const r = await loggedIn(a)
    await r.ok(IPC.license.activate, { token: issue('owner_permanent', START, null) })
    expect(existsSync(join(dir, 'license-state.json'))).toBe(true)
    a.handle.sqlite.prepare('UPDATE license_state SET license_token = NULL').run()
    const { LicenseService } = await import('../../electron/services/license.service')
    const restarted = new LicenseService(a.services.ctx, a.services.access, a.services.audit, {
      machineId: MACHINE,
      publicKeyPem: keys.publicPem,
      mirrorFile: join(dir, 'license-state.json')
    })
    expect(restarted.status()).toMatchObject({ type: 'owner_permanent', state: 'active' })
  })
})

describe('reloj alterado (clock_tampered)', () => {
  it('atrasar el reloj más de 1 h pasa a solo lectura; al corregirlo vuelve a operar', async () => {
    const a = await boot()
    const r = await loggedIn(a)
    const product = await prepareShop(r, a)
    await r.ok(IPC.license.activate, { token: issue('monthly', START, 30) })
    await liveDays(a, r, 40) // vencida y fuera de gracia
    expect(a.services.license.status().state).toBe('read_only')

    // Atraso de Windows para «revivir» la licencia vencida.
    a.clock.set('2026-12-20T18:00:00.000Z')
    const status = await r.ok<LicenseStatus>(IPC.license.status)
    expect(status).toMatchObject({ state: 'clock_tampered', writable: false, warning: true })
    expect(await r.call(IPC.sales.complete, sale(product.id))).toMatchObject({ ok: false, code: 'LICENSE_READ_ONLY', message: expect.stringContaining('fecha') })
    // La lectura sigue disponible y la marca monotónica no retrocede.
    expect(await r.ok<unknown[]>(IPC.sales.list, {})).toHaveLength(0)
    const lastSeen = (a.handle.sqlite.prepare('SELECT last_seen_at AS v FROM license_state').get() as { v: string }).v
    expect(Date.parse(lastSeen)).toBeGreaterThan(Date.parse('2027-01-01T00:00:00.000Z'))

    // Retroceso dentro de la tolerancia (cambio de horario): no se considera alterado.
    const a2 = await createTestApp({ license: { machineId: MACHINE, publicKeyPem: keys.publicPem, mirrorFile: null } }, new FixedClock(START))
    try {
      a2.services.license.initialize()
      a2.clock.advanceMinutes(120)
      a2.services.license.status()
      a2.clock.set(new Date(a2.clock.now().getTime() - CLOCK_TOLERANCE_MS + 60_000).toISOString())
      expect(a2.services.license.status().state).toBe('active')
      a2.clock.advanceMinutes(-2 * 60)
      expect(a2.services.license.status().state).toBe('clock_tampered')
      // Corregir la hora devuelve el estado normal.
      a2.clock.set(new Date(Date.parse(START) + 3 * 60 * 60 * 1000).toISOString())
      expect(a2.services.license.status().state).toBe('active')
    } finally {
      a2.close()
    }
  })

  it('aunque borren la marca monotónica, la última venta o registro de auditoría delata el atraso', async () => {
    const a = await boot(false)
    const r = await loggedIn(a)
    const product = await prepareShop(r, a)
    await liveDays(a, r, 5)
    await r.ok(IPC.sales.complete, sale(product.id))
    a.handle.sqlite.prepare('DELETE FROM license_state').run()
    a.clock.advanceDays(-3)
    expect(a.services.license.status().state).toBe('clock_tampered')
    await r.ok(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    expect(await r.call(IPC.sales.complete, sale(product.id))).toMatchObject({ ok: false, code: 'LICENSE_READ_ONLY' })
  })
})

/** Ronda 2 del árbitro: tabla literal, todos los canales de escritura, constantes y reloj. */
describe('política de canales: tabla literal completa (R1-07)', () => {
  it('ningún canal cambia de clase sin que esta prueba falle', () => {
    expect({ ...CHANNEL_LICENSE_POLICY }).toEqual({
      'audit:filters': 'read',
      'audit:list': 'read',
      'auth:change-password': 'always',
      'auth:login': 'always',
      'auth:logout': 'always',
      'auth:ping': 'always',
      'auth:recover': 'always',
      'auth:session': 'always',
      'backups:create': 'read',
      'backups:inspect': 'read',
      'backups:list': 'read',
      'backups:pick-file': 'read',
      'backups:restore': 'read',
      'backups:status': 'read',
      'cash:close': 'read',
      'cash:current': 'read',
      'cash:list': 'read',
      'cash:movement': 'write',
      'cash:open': 'write',
      'cash:summary': 'read',
      'catalog:categories': 'read',
      'catalog:create-category': 'write',
      'catalog:units': 'read',
      'catalog:update-category': 'write',
      'cloud:clear': 'read',
      'cloud:configure': 'read',
      'cloud:download': 'read',
      'cloud:list-remote': 'read',
      'cloud:status': 'read',
      'cloud:test': 'read',
      'cloud:upload': 'read',
      'inventory:adjust': 'write',
      'inventory:alerts': 'read',
      'inventory:batches': 'read',
      'inventory:lowStock': 'read',
      'inventory:movements': 'read',
      'inventory:receipts': 'read',
      'inventory:receive': 'write',
      'license:activate': 'always',
      'license:status': 'always',
      'payments:pending': 'read',
      'payments:verify': 'write',
      'products:add-barcode': 'write',
      'products:create': 'write',
      'products:discardImage': 'write',
      'products:exportExcel': 'read',
      'products:find-by-code': 'read',
      'products:generate-barcode': 'write',
      'products:get': 'read',
      'products:pickImage': 'write',
      'products:remove-barcode': 'write',
      'products:removeImage': 'write',
      'products:search': 'read',
      'products:set-active': 'write',
      'products:set-primary-barcode': 'write',
      'products:update': 'write',
      'reports:sales': 'read',
      'reports:save-csv': 'read',
      'reports:salesDetail': 'read',
      'reports:inventory': 'read',
      'reports:exportExcel': 'read',
      'roles:list': 'read',
      'roles:permissions': 'read',
      'roles:set-permissions': 'write',
      'sales:cancel': 'write',
      'sales:collect-balance': 'write',
      'sales:complete': 'write',
      'sales:discard-held': 'write',
      'sales:find-by-folio': 'read',
      'sales:get': 'read',
      'sales:held': 'read',
      'sales:hold': 'write',
      'sales:list': 'read',
      'sales:refund': 'write',
      'sales:refunds': 'read',
      'settings:get': 'read',
      'settings:update': 'write',
      'setup:create': 'always',
      'setup:status': 'always',
      'tickets:preview': 'read',
      'tickets:print': 'read',
      'tickets:printers': 'read',
      'users:create': 'write',
      'users:list': 'read',
      'users:reset-password': 'write',
      'users:set-active': 'write',
      'users:unlock': 'write',
      'users:update': 'write',
    })
  })

  it('en solo lectura, TODO canal de escritura responde LICENSE_READ_ONLY sin tocar la base; ningún canal de lectura lo hace', async () => {
    const a = await boot()
    const r = await loggedIn(a)
    await prepareShop(r, a)
    await liveDays(a, r, TRIAL_DAYS)
    expect(a.services.license.status().state).toBe('read_only')
    const tables = ['sales', 'products', 'users', 'cash_registers', 'cash_movements', 'inventory_batches', 'inventory_movements', 'categories', 'app_settings', 'role_permissions', 'product_barcodes']
    const snapshot = () => tables.map((t) => JSON.stringify(a.handle.sqlite.prepare(`SELECT * FROM ${t}`).all()))
    const before = snapshot()
    const channels = Object.keys(CHANNEL_LICENSE_POLICY) as IpcChannel[]
    const writes = channels.filter((c) => CHANNEL_LICENSE_POLICY[c] === 'write')
    expect(writes).toHaveLength(30)
    for (const channel of writes) {
      expect(await r.call(channel, {}), channel).toMatchObject({ ok: false, code: 'LICENSE_READ_ONLY' })
    }
    expect(snapshot()).toEqual(before)
    a.services.settings.update(a.superadminId, { 'backups.directory': join(dir, 'respaldos') })
    for (const channel of channels.filter((c) => CHANNEL_LICENSE_POLICY[c] !== 'write' && c !== IPC.auth.logout && c !== IPC.setup.create)) {
      const result = await r.call(channel, {})
      expect(result.ok ? 'ok' : (result as { code: string }).code, channel).not.toBe('LICENSE_READ_ONLY')
    }
  })
})

describe('constantes comerciales literales (R1-07)', () => {
  it('30 días de prueba, 5 de gracia, aviso a 7 días, tolerancia de 1 h y retroceso acumulado de 6 h', () => {
    expect(TRIAL_DAYS).toBe(30)
    expect(GRACE_DAYS).toBe(5)
    expect(WARNING_DAYS).toBe(7)
    expect(CLOCK_TOLERANCE_MS).toBe(3_600_000)
    expect(ROLLBACK_LIMIT_MS).toBe(21_600_000)
  })

  it('bordes exactos de la prueba: activa hasta 1 ms antes de 30 días, aviso desde 7 días y no a 8', async () => {
    const a = await boot(false)
    a.services.license.initialize()
    const start = Date.parse(START)
    const at = (ms: number) => {
      a.clock.set(new Date(start + ms).toISOString())
      return a.services.license.status()
    }
    expect(at((TRIAL_DAYS - 8) * DAY)).toMatchObject({ state: 'active', daysLeft: 8, warning: false })
    expect(at((TRIAL_DAYS - 7) * DAY)).toMatchObject({ state: 'active', daysLeft: 7, warning: true })
    expect(at(30 * DAY - 1)).toMatchObject({ state: 'active', writable: true, daysLeft: 1 })
    expect(at(30 * DAY)).toMatchObject({ state: 'read_only', writable: false, daysLeft: 0 })
  })

  it('bordes exactos de la gracia: 5 días tras vencer, ni uno más', async () => {
    const a = await boot(false)
    const r = await loggedIn(a)
    await r.ok(IPC.license.activate, { token: issue('monthly', START, 30) })
    const end = Date.parse(START) + 30 * DAY
    const at = (ms: number) => {
      a.clock.set(new Date(end + ms).toISOString())
      return a.services.license.status()
    }
    expect(at(-1)).toMatchObject({ state: 'active', daysLeft: 1 })
    expect(at(0)).toMatchObject({ state: 'grace', writable: true, daysLeft: 5, graceEndsAt: new Date(end + 5 * DAY).toISOString() })
    expect(at(5 * DAY - 1)).toMatchObject({ state: 'grace', daysLeft: 1 })
    expect(at(5 * DAY)).toMatchObject({ state: 'read_only', writable: false })
  })

  it('una copia en userData con un inicio de prueba más antiguo que la base gana (la prueba no se reinicia)', async () => {
    const older = new Date(Date.parse(START) - 20 * DAY).toISOString()
    writeFileSync(join(dir, 'license-state.json'), JSON.stringify({ v: 1, machineId: MACHINE, trialStartedAt: older, lastSeenAt: older, rollbackMs: 0, licenseToken: null }))
    const a = await boot()
    expect(a.services.license.status()).toMatchObject({ type: 'trial', state: 'active', daysLeft: 10 })
    expect((a.handle.sqlite.prepare('SELECT trial_started_at AS s FROM license_state').get() as { s: string }).s).toBe(older)
    // Y una copia con fecha POSTERIOR no extiende nada.
    writeFileSync(join(dir, 'license-state.json'), JSON.stringify({ v: 1, machineId: MACHINE, trialStartedAt: START, lastSeenAt: START, rollbackMs: 0, licenseToken: null }))
    const restarted = new LicenseService(a.services.ctx, a.services.access, a.services.audit, { machineId: MACHINE, publicKeyPem: keys.publicPem, mirrorFile: join(dir, 'license-state.json') })
    expect(restarted.status()).toMatchObject({ daysLeft: 10 })
  })
})

describe('reloj: ataques graduales, base ajena y ajuste firmado (R1-01, R1-02)', () => {
  it('atrasar 59 min cada hora (por debajo de la tolerancia) se acumula y termina en clock_tampered', async () => {
    const a = await boot()
    a.services.license.initialize()
    const states: string[] = []
    for (let hour = 1; hour <= 7; hour++) {
      a.clock.advanceMinutes(60)
      a.services.license.status()
      a.clock.advanceMinutes(-59)
      states.push(a.services.license.status().state)
    }
    // 6 × 59 min = 354 min ≤ 6 h; el séptimo atraso (413 min) lo supera.
    expect(states).toEqual(['active', 'active', 'active', 'active', 'active', 'active', 'clock_tampered'])
    // El retroceso acumulado sobrevive a borrar la fila (queda en la copia de userData)…
    a.handle.sqlite.prepare('DELETE FROM license_state').run()
    const restarted = new LicenseService(a.services.ctx, a.services.access, a.services.audit, { machineId: MACHINE, publicKeyPem: keys.publicPem, mirrorFile: join(dir, 'license-state.json') })
    expect(restarted.status().state).toBe('clock_tampered')
    // …y avanzar el reloj no lo «paga»: solo un ajuste firmado lo limpia.
    a.clock.advanceDays(3)
    expect(restarted.status().state).toBe('clock_tampered')
  })

  it('correcciones normales de NTP (segundos) nunca se acercan al límite', async () => {
    const a = await boot(false)
    a.services.license.initialize()
    for (let i = 0; i < 500; i++) {
      a.clock.advanceMinutes(30)
      a.services.license.status()
      a.clock.set(new Date(a.clock.now().getTime() - 2000).toISOString())
      a.services.license.status()
    }
    expect(a.services.license.status().state).not.toBe('clock_tampered')
  })

  it('reloj adelantado por error: queda en clock_tampered y un clock_reset firmado lo recupera (y solo en su ventana)', async () => {
    const a = await boot()
    const r = await loggedIn(a)
    await r.ok(IPC.license.activate, { token: issue('owner_permanent', START, null) })
    // La pila del BIOS falla y Windows arranca un año adelante: se registran inicios de sesión con esa fecha.
    a.clock.set('2027-12-09T18:00:00.000Z')
    await r.ok(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    // Se corrige la fecha: todo lo registrado está «en el futuro».
    a.clock.set(new Date(Date.parse(START) + DAY).toISOString())
    await r.ok(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    expect(a.services.license.status().state).toBe('clock_tampered')
    const now = a.clock.now().toISOString()

    // Rechazos: otro equipo, ventana vencida, emitido en el futuro, sin permiso.
    expect(await r.call(IPC.license.activate, { token: issue('clock_reset', now, 2, OTHER_MACHINE) })).toMatchObject({ ok: false, code: 'LICENSE_INVALID' })
    const stale = new Date(Date.parse(now) - 3 * DAY).toISOString()
    expect(await r.call(IPC.license.activate, { token: issue('clock_reset', stale, 2) })).toMatchObject({ ok: false, code: 'LICENSE_INVALID', message: expect.stringContaining('ya no es válido') })
    expect(await r.call(IPC.license.activate, { token: issue('clock_reset', new Date(Date.parse(now) + 2 * 3_600_000).toISOString(), 2) })).toMatchObject({ ok: false, code: 'LICENSE_INVALID' })
    const sellerId = await a.createUser('seller', 'vende2', 'Temporal123')
    expect(() => a.services.license.activate(sellerId, { token: issue('clock_reset', now, 2) })).toThrow(/permiso/)
    expect(a.services.license.status().state).toBe('clock_tampered')

    // Ajuste válido: vuelve a operar con la licencia que ya tenía; queda auditado y no reemplaza la licencia.
    const reset = await r.ok<LicenseStatus>(IPC.license.activate, { token: issue('clock_reset', now, 2) })
    expect(reset).toMatchObject({ type: 'owner_permanent', state: 'active', writable: true })
    expect(JSON.stringify(a.handle.sqlite.prepare("SELECT action FROM audit_logs WHERE action = 'license.clock_reset'").all())).toContain('license.clock_reset')
    // Reiniciar la app (con la copia de userData) conserva la recuperación.
    const restarted = new LicenseService(a.services.ctx, a.services.access, a.services.audit, { machineId: MACHINE, publicKeyPem: keys.publicPem, mirrorFile: join(dir, 'license-state.json') })
    expect(restarted.status()).toMatchObject({ type: 'owner_permanent', state: 'active' })
    // La protección sigue viva después del ajuste: atrasar 2 h vuelve a bloquear.
    a.clock.advanceMinutes(-120)
    expect(restarted.status().state).toBe('clock_tampered')
  })

  it('una base copiada de otro equipo no trae prueba: solo lectura hasta activar una licencia para este equipo', async () => {
    const a = await boot(false)
    a.services.license.initialize()
    const foreign = new LicenseService(a.services.ctx, a.services.access, a.services.audit, { machineId: OTHER_MACHINE, publicKeyPem: keys.publicPem, mirrorFile: null })
    expect(foreign.status()).toMatchObject({ type: 'trial', state: 'read_only', writable: false, machineId: OTHER_MACHINE, message: expect.stringContaining('otro equipo') })
    expect(() => foreign.assertWritable()).toThrow(expect.objectContaining({ code: 'LICENSE_READ_ONLY' }))
    expect(foreign.activate(a.superadminId, { token: issue('annual', START, 365, OTHER_MACHINE) })).toMatchObject({ type: 'annual', state: 'active', writable: true })
  })
})

describe('Ronda 3 (N-01, N-04, N-05)', () => {
  it('N-01: un clock_reset es de un solo uso; regresar el reloj a su ventana y pegarlo otra vez no revive nada', async () => {
    const a = await boot()
    const r = await loggedIn(a)
    const product = await prepareShop(r, a)
    await r.ok(IPC.license.activate, { token: issue('monthly', START, 30) })
    // Día 10: un error de reloj legítimo y su ajuste firmado.
    await liveDays(a, r, 10)
    const resetAt = a.clock.now().toISOString()
    const reset = issue('clock_reset', resetAt, 2)
    a.clock.advanceDays(400)
    await r.ok(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    a.clock.set(resetAt)
    expect(a.services.license.status().state).toBe('clock_tampered')
    expect(await r.ok<LicenseStatus>(IPC.license.activate, { token: reset })).toMatchObject({ state: 'active', writable: true })

    // La mensual vence; el cliente intenta reutilizar el mismo ajuste (reloj de nuevo en su ventana).
    await liveDays(a, r, 40)
    expect(a.services.license.status().writable).toBe(false)
    a.clock.set(new Date(Date.parse(resetAt) + 3_600_000).toISOString())
    expect(await r.call(IPC.license.activate, { token: reset })).toMatchObject({ ok: false, code: 'LICENSE_INVALID', message: expect.stringContaining('ya se usó') })
    // Un ajuste más antiguo que el último aplicado también se rechaza.
    const older = issue('clock_reset', new Date(Date.parse(resetAt) - 3_600_000).toISOString(), 2)
    expect(await r.call(IPC.license.activate, { token: older })).toMatchObject({ ok: false, message: expect.stringContaining('ya se usó') })
    expect(a.services.license.status().writable).toBe(false)
    expect(await r.call(IPC.sales.complete, sale(product.id))).toMatchObject({ ok: false, code: 'LICENSE_READ_ONLY' })

    // Ni borrando la fila ni la copia de userData: la auditoría (solo inserción) recuerda el ajuste.
    a.handle.sqlite.prepare('DELETE FROM license_state').run()
    rmSync(join(dir, 'license-state.json'), { force: true })
    const fresh = new LicenseService(a.services.ctx, a.services.access, a.services.audit, { machineId: MACHINE, publicKeyPem: keys.publicPem, mirrorFile: null })
    expect(() => fresh.activate(a.superadminId, { token: reset })).toThrow(/ya se usó/)
  })

  it('N-01: un ajuste emitido durante la prueba no revive la prueba vencida', async () => {
    const a = await boot()
    const r = await loggedIn(a)
    await liveDays(a, r, 5)
    const resetAt = a.clock.now().toISOString()
    const reset = issue('clock_reset', resetAt, 2)
    expect(await r.ok<LicenseStatus>(IPC.license.activate, { token: reset })).toMatchObject({ type: 'trial', state: 'active' })
    await liveDays(a, r, 60)
    expect(a.services.license.status()).toMatchObject({ type: 'trial', state: 'read_only' })
    a.clock.set(resetAt)
    expect(await r.call(IPC.license.activate, { token: reset })).toMatchObject({ ok: false, code: 'LICENSE_INVALID' })
    expect(a.services.license.status().writable).toBe(false)
  })

  it('N-04: un clock_reset guardado a mano como licencia (base o copia) no cuenta como licencia', async () => {
    const a = await boot()
    const reset = issue('clock_reset', START, 3)
    a.services.license.initialize()
    a.handle.sqlite.prepare('UPDATE license_state SET license_token = ?').run(reset)
    const mirrorFile = join(dir, 'license-state.json')
    writeFileSync(mirrorFile, JSON.stringify({ ...JSON.parse(readFileSync(mirrorFile, 'utf8')), licenseToken: reset }))
    const restarted = new LicenseService(a.services.ctx, a.services.access, a.services.audit, { machineId: MACHINE, publicKeyPem: keys.publicPem, mirrorFile })
    expect(restarted.status()).toMatchObject({ type: 'trial', licenseId: null, message: expect.stringContaining('no es válida') })
    // Pasada la prueba, el «ajuste» guardado no da 72 h + gracia de operación.
    a.clock.advanceDays(TRIAL_DAYS)
    expect(restarted.status()).toMatchObject({ type: 'trial', state: 'read_only', writable: false })
  })

  it('N-05: el retroceso acumulado se hereda de la copia por cada camino (fila nueva y fila existente)', async () => {
    const mirrorFile = join(dir, 'license-state.json')
    const tampered = { v: 1, machineId: MACHINE, trialStartedAt: START, lastSeenAt: START, rollbackMs: ROLLBACK_LIMIT_MS + 60_000, licenseToken: null }
    // Camino 1: la fila no existe; ensureRow debe tomar rollbackMs de la copia.
    writeFileSync(mirrorFile, JSON.stringify(tampered))
    const a = await boot()
    expect(a.services.license.status().state).toBe('clock_tampered')
    expect((a.handle.sqlite.prepare('SELECT rollback_ms AS r FROM license_state').get() as { r: number }).r).toBeGreaterThan(ROLLBACK_LIMIT_MS)
    // Camino 2: la fila existe con rollback 0 (editada); evaluate debe tomar el máximo con la copia.
    a.handle.sqlite.prepare('UPDATE license_state SET rollback_ms = 0').run()
    writeFileSync(mirrorFile, JSON.stringify(tampered))
    const restarted = new LicenseService(a.services.ctx, a.services.access, a.services.audit, { machineId: MACHINE, publicKeyPem: keys.publicPem, mirrorFile })
    expect(restarted.status().state).toBe('clock_tampered')
    // Y la copia no puede BAJARLO: con la fila en el límite y la copia en 0, sigue alterado.
    a.handle.sqlite.prepare('UPDATE license_state SET rollback_ms = ?').run(ROLLBACK_LIMIT_MS + 60_000)
    writeFileSync(mirrorFile, JSON.stringify({ ...tampered, rollbackMs: 0 }))
    const again = new LicenseService(a.services.ctx, a.services.access, a.services.audit, { machineId: MACHINE, publicKeyPem: keys.publicPem, mirrorFile })
    expect(again.status().state).toBe('clock_tampered')
  })
})

describe('Ronda 3, árbitro final (H-01)', () => {
  it('restaurar una base anterior al ajuste no permite reutilizarlo: la copia de userData lo recuerda', async () => {
    const a = await boot()
    const r = await loggedIn(a)
    const resetAt = a.clock.now().toISOString()
    const reset = issue('clock_reset', resetAt, 2)
    await r.ok(IPC.license.activate, { token: reset })
    // Otra base (como una restaurada de antes del ajuste: sin fila ni auditoría del ajuste), misma copia.
    const b = await createTestApp({ license: { machineId: MACHINE, publicKeyPem: keys.publicPem, mirrorFile: join(dir, 'license-state.json') } }, new FixedClock(resetAt))
    try {
      expect(() => b.services.license.activate(b.superadminId, { token: reset })).toThrow(/ya se usó/)
    } finally {
      b.close()
    }
  })
})

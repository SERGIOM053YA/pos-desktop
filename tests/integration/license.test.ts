import { generateKeyPairSync } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IPC, type IpcChannel } from '@shared/ipc'
import type { Result } from '@shared/result'
import type { LicenseStatus } from '@shared/types'
import { allHandlers } from '../../electron/ipc'
import { createInvoker, type IpcDeps, type Logger } from '../../electron/ipc/handler'
import { CHANNEL_LICENSE_POLICY, licensePolicy } from '../../electron/ipc/license-policy'
import { FixedClock } from '../../electron/lib/time'
import { CLOCK_TOLERANCE_MS, GRACE_DAYS, TRIAL_DAYS } from '../../electron/services/license.service'
import type { IssuableLicenseType } from '../../electron/services/license-token'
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

function issue(type: IssuableLicenseType, issuedAt: string, days: number | null, machineId = MACHINE): string {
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

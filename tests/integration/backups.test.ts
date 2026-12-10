import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '@shared/ipc'
import type { Result } from '@shared/result'
import { openDatabase, runMigrations, type DatabaseHandle } from '../../electron/database/connection'
import { seedDatabase } from '../../electron/database/seed'
import { allHandlers } from '../../electron/ipc'
import { createInvoker, type IpcDeps, type Logger } from '../../electron/ipc/handler'
import { FixedClock } from '../../electron/lib/time'
import { createServices, type Services } from '../../electron/services'
import { sha256File } from '../../electron/services/backup.service'
import { AppError } from '../../electron/services/errors'
import { runExitBackup } from '../../electron/services/exit-backup'
import { SessionManager } from '../../electron/session'
import { makeTempDir, removeTempDir } from '../helpers/temp-dir'
import { DEFAULT_PASSWORD, fastHasher, MIGRATIONS, SUPERADMIN, unitId } from '../helpers/test-app'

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

interface FileApp {
  dir: string
  dbFile: string
  backupDir: string
  handle: DatabaseHandle
  clock: FixedClock
  services: Services
  superadminId: number
  adminId: number
  sellerId: number
}

/** Base en archivo (la restauración reemplaza el archivo real), con Superadmin, Administrador y Vendedor. */
async function createFileApp(dir: string, withUsers = true): Promise<FileApp> {
  const dbFile = join(dir, 'pos_database.sqlite')
  const backupDir = join(dir, 'Respaldos')
  const clock = new FixedClock('2026-12-09T18:00:00.000Z')
  const handle = openDatabase(dbFile)
  runMigrations(handle, MIGRATIONS)
  seedDatabase(handle, clock.now().toISOString())
  const services = createServices(handle, clock, fastHasher, { dbFile, defaultDirectory: backupDir })
  let superadminId = 0
  let adminId = 0
  let sellerId = 0
  if (withUsers) {
    await services.auth.createInitialSuperadmin(SUPERADMIN)
    superadminId = services.ctx.repos.users.findByUsername(SUPERADMIN.username)!.id
    const mk = async (roleKey: 'admin' | 'seller', username: string) =>
      (await services.users.create(superadminId, { username, fullName: username, roleKey, temporaryPassword: DEFAULT_PASSWORD })).id
    adminId = await mk('admin', 'gerente')
    sellerId = await mk('seller', 'vende1')
  }
  return { dir, dbFile, backupDir, handle, clock, services, superadminId, adminId, sellerId }
}

/** Una venta en efectivo, para distinguir el estado antes y después de un respaldo. */
const productOf = new WeakMap<FileApp, number>()
async function sell(app: FileApp): Promise<void> {
  if (!app.services.ctx.repos.cash.findOpenRow()) app.services.cash.open(app.adminId, { openingAmount: 0 })
  let productId = productOf.get(app)
  if (productId === undefined) {
    productId = app.services.products.create(app.adminId, { name: 'Jabón', unitId: unitId(app, 'pza'), salePrice: 2500 }).id
    app.services.inventory.receive(app.adminId, { items: [{ productId, qty: 100, unitCost: 1000 }] })
    productOf.set(app, productId)
  }
  await app.services.sales.complete(app.adminId, {
    lines: [{ productId, qty: 1 }],
    payments: { cashReceived: 2500, transfers: [] }
  })
}

/** SEC-S3-001: simula elegir el archivo en el diálogo nativo (único camino para aprobar una ruta externa). */
const approve = (app: FileApp, path: string, userId = app.superadminId) => app.services.backups.pickExternalFile(userId, async () => path)

const salesIn = (file: string) => {
  const db = new Database(file, { readonly: true })
  try {
    return (db.prepare(`SELECT count(*) AS n FROM sales WHERE status <> 'held'`).get() as { n: number }).n
  } finally {
    db.close()
  }
}

describe('respaldos (RF-014, CA-015)', () => {
  let dir: string
  let app: FileApp

  beforeEach(async () => {
    dir = makeTempDir('pos-backup-')
    app = await createFileApp(dir)
  })
  afterEach(() => {
    app.handle.close()
    removeTempDir(dir)
  })

  it('respaldo manual: archivo verificado, SHA-256, historial y auditoría', async () => {
    await sell(app)
    const b = await app.services.backups.createManual(app.adminId)
    expect(b).toMatchObject({ trigger: 'manual', integrityOk: true, exists: true, fileName: 'pos-respaldo-20261209-180000-manual.sqlite' })
    expect(b.filePath.startsWith(app.backupDir)).toBe(true)
    expect(await sha256File(b.filePath)).toBe(b.sha256)
    expect(b.sizeBytes).toBeGreaterThan(0)
    expect(salesIn(b.filePath)).toBe(1)
    expect(readdirSync(app.backupDir).filter((f) => f.endsWith('.partial'))).toEqual([])
    const status = app.services.backups.status(app.adminId)
    expect(status).toMatchObject({ directory: app.backupDir, retention: 30, lastBackup: { id: b.id } })
    expect(app.services.backups.list(app.superadminId)).toHaveLength(1)
    const audit = app.handle.sqlite.prepare(`SELECT action, user_id AS userId FROM audit_logs WHERE module = 'backups'`).all()
    expect(audit).toEqual([{ action: 'backup.created', userId: app.adminId }])
  })

  it('permisos: el vendedor no respalda ni consulta; el administrador no restaura', async () => {
    expect(await codeOf(() => app.services.backups.createManual(app.sellerId))).toBe('FORBIDDEN')
    expect(await codeOf(() => app.services.backups.list(app.sellerId))).toBe('FORBIDDEN')
    const b = await app.services.backups.createManual(app.adminId)
    expect(await codeOf(() => app.services.backups.restore(app.adminId, { backupId: b.id, confirmation: 'RESTAURAR' }))).toBe('FORBIDDEN')
  })

  it('retención: conserva los últimos N archivos y deja el historial', async () => {
    app.services.settings.update(app.superadminId, { 'backups.retention': 2 })
    const made = []
    for (let i = 0; i < 3; i++) {
      made.push(await app.services.backups.createManual(app.adminId))
      app.clock.advanceMinutes(1)
    }
    const list = app.services.backups.list(app.adminId)
    expect(list.map((b) => b.exists)).toEqual([true, true, false])
    expect(existsSync(made[0]!.filePath)).toBe(false)
    expect(readdirSync(app.backupDir)).toHaveLength(2)
    expect(app.handle.sqlite.prepare(`SELECT count(*) AS n FROM audit_logs WHERE action = 'backup.pruned'`).get()).toEqual({ n: 1 })
  })

  it('carpeta configurada: se crea si no existe; una ruta relativa se rechaza', async () => {
    const custom = join(dir, 'usb', 'POS')
    app.services.settings.update(app.superadminId, { 'backups.directory': custom })
    const b = await app.services.backups.createManual(app.adminId)
    expect(b.filePath.startsWith(custom)).toBe(true)
    app.services.settings.update(app.superadminId, { 'backups.directory': 'respaldos' })
    expect(await codeOf(() => app.services.backups.createManual(app.adminId))).toBe('VALIDATION')
  })

  it('mismo segundo: nombres distintos; restos .partial de un corte se limpian', async () => {
    mkdirSync(app.backupDir, { recursive: true })
    writeFileSync(join(app.backupDir, 'pos-respaldo-viejo.sqlite.partial'), 'basura')
    const a = await app.services.backups.createManual(app.adminId)
    const b = await app.services.backups.createManual(app.adminId)
    expect(a.fileName).not.toBe(b.fileName)
    expect(b.fileName).toMatch(/-manual-2\.sqlite$/)
    expect(readdirSync(app.backupDir).some((f) => f.endsWith('.partial'))).toBe(false)
  })

  it('no corre dos respaldos a la vez', async () => {
    const first = app.services.backups.createManual(app.adminId)
    expect(await codeOf(() => app.services.backups.createManual(app.adminId))).toBe('CONFLICT')
    await first
  })

  it('si la carpeta no se puede usar, falla con BACKUP_FAILED y queda en auditoría', async () => {
    // Un archivo ocupa el lugar de la carpeta.
    const blocked = join(dir, 'ocupado')
    writeFileSync(blocked, 'x')
    app.services.settings.update(app.superadminId, { 'backups.directory': join(blocked, 'sub') })
    expect(await codeOf(() => app.services.backups.createManual(app.adminId))).toBe('BACKUP_FAILED')
    expect(app.handle.sqlite.prepare(`SELECT count(*) AS n FROM audit_logs WHERE action = 'backup.failed'`).get()).toEqual({ n: 1 })
  })

  it('respaldo al cerrar: solo después del asistente inicial', async () => {
    expect(app.services.backups.wantsExitBackup()).toBe(true)
    const b = await app.services.backups.createOnExit(null)
    expect(b).toMatchObject({ trigger: 'on_exit', userName: null })
  })

  describe('revisión antes de restaurar', () => {
    it('del historial: restaurable; alterado: hash distinto', async () => {
      const b = await app.services.backups.createManual(app.adminId)
      const ok = await app.services.backups.inspect(app.superadminId, { backupId: b.id })
      expect(ok).toMatchObject({ restorable: true, hashMatches: true, isPosDatabase: true, integrityOk: true, salesCount: 0 })
      appendFileSync(b.filePath, 'x')
      const bad = await app.services.backups.inspect(app.superadminId, { backupId: b.id })
      expect(bad.hashMatches).toBe(false)
      expect(bad.restorable).toBe(false)
    })

    it('archivos externos: otra base SQLite, basura, versión más nueva, la base en uso o ruta relativa', async () => {
      const other = join(dir, 'otra.sqlite')
      const o = new Database(other)
      o.exec('CREATE TABLE x (id INTEGER)')
      o.close()
      await approve(app, other)
      expect(await app.services.backups.inspect(app.superadminId, { filePath: other })).toMatchObject({
        isPosDatabase: false,
        restorable: false,
        hashMatches: null
      })

      const junk = join(dir, 'basura.sqlite')
      writeFileSync(junk, 'esto no es sqlite')
      await approve(app, junk)
      expect(await app.services.backups.inspect(app.superadminId, { filePath: junk })).toMatchObject({ integrityOk: false, restorable: false })

      const b = await app.services.backups.createManual(app.adminId)
      const newer = join(dir, 'nueva.sqlite')
      copyFileSync(b.filePath, newer)
      const n = new Database(newer)
      // drizzle crea la tabla con `id SERIAL`, que en SQLite queda NULL: se identifica por fecha.
      n.prepare(
        'UPDATE __drizzle_migrations SET created_at = created_at + 1000000 WHERE created_at = (SELECT max(created_at) FROM __drizzle_migrations)'
      ).run()
      n.close()
      await approve(app, newer)
      const insp = await app.services.backups.inspect(app.superadminId, { filePath: newer })
      expect(insp.restorable).toBe(false)
      expect(insp.problems.join(' ')).toMatch(/versión más nueva/)

      await approve(app, app.dbFile)
      expect((await app.services.backups.inspect(app.superadminId, { filePath: app.dbFile })).problems.join(' ')).toMatch(/en uso/)
      expect(await codeOf(() => app.services.backups.inspect(app.superadminId, { filePath: 'rel/x.sqlite' }))).toBe('VALIDATION')
      expect(await codeOf(() => app.services.backups.inspect(app.superadminId, { filePath: join(dir, 'no-existe.sqlite') }))).toBe('FORBIDDEN')
      expect(await codeOf(() => app.services.backups.inspect(app.superadminId, { backupId: 999 }))).toBe('NOT_FOUND')
      expect(await codeOf(() => app.services.backups.inspect(app.superadminId, {}))).toBe('ZOD')
    })
  })

  describe('restauración (CA-016)', () => {
    it('recupera el estado del respaldo, deja respaldo previo y registro en la base restaurada', async () => {
      await sell(app)
      const b = await app.services.backups.createManual(app.adminId)
      await sell(app)
      expect(salesIn(app.dbFile)).toBe(2)

      expect(await codeOf(() => app.services.backups.restore(app.superadminId, { backupId: b.id, confirmation: 'si' }))).toBe('ZOD')
      const r = await app.services.backups.restore(app.superadminId, { backupId: b.id, confirmation: 'restaurar' })
      expect(r.restartRequired).toBe(true)
      expect(r.preRestore.trigger).toBe('pre_restore')
      expect(salesIn(r.preRestore.filePath)).toBe(2)
      expect(app.services.backups.isRestored()).toBe(true)
      expect(app.handle.sqlite.open).toBe(false)
      expect(existsSync(`${app.dbFile}.restoring`)).toBe(false)

      // Al reiniciar: la base restaurada tiene 1 venta, está íntegra y sabe que fue restaurada.
      const reopened = openDatabase(app.dbFile)
      try {
        expect((reopened.sqlite.prepare(`SELECT count(*) AS n FROM sales WHERE status <> 'held'`).get() as { n: number }).n).toBe(1)
        expect(reopened.sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
        const rows = reopened.sqlite.prepare(`SELECT "trigger" AS t, user_id AS u FROM backups ORDER BY id`).all()
        expect(rows).toEqual([{ t: 'pre_restore', u: app.superadminId }])
        const audit = reopened.sqlite.prepare(`SELECT action, user_id AS u, new_data AS d FROM audit_logs WHERE action = 'backup.restored'`).get() as {
          u: number
          d: string
        }
        expect(audit.u).toBe(app.superadminId)
        expect(JSON.parse(audit.d)).toMatchObject({ source: b.fileName, preRestore: r.preRestore.fileName, by: SUPERADMIN.username })
      } finally {
        reopened.close()
      }
      // Tras restaurar ya no hay respaldo al cerrar.
      expect(app.services.backups.wantsExitBackup()).toBe(false)
      expect(await app.services.backups.createOnExit(null)).toBeNull()
    })

    it('desde un archivo externo (USB); un respaldo dañado no se restaura y no cambia nada', async () => {
      const b = await app.services.backups.createManual(app.adminId)
      const usb = join(dir, 'usb')
      mkdirSync(usb)
      const external = join(usb, 'copia.sqlite')
      copyFileSync(b.filePath, external)

      const junk = join(usb, 'danado.sqlite')
      writeFileSync(junk, 'no sirve')
      await approve(app, junk)
      await approve(app, external)
      expect(await codeOf(() => app.services.backups.restore(app.superadminId, { filePath: junk, confirmation: 'RESTAURAR' }))).toBe('CONFLICT')
      expect(app.handle.sqlite.open).toBe(true)
      expect(app.services.backups.list(app.superadminId).some((x) => x.trigger === 'pre_restore')).toBe(false)

      await app.services.backups.restore(app.superadminId, { filePath: external, confirmation: 'RESTAURAR' })
      expect(app.handle.sqlite.open).toBe(false)
    })

    it('el archivo del historial que ya no existe no se restaura', async () => {
      app.services.settings.update(app.superadminId, { 'backups.retention': 1 })
      const old = await app.services.backups.createManual(app.adminId)
      app.clock.advanceMinutes(1)
      await app.services.backups.createManual(app.adminId)
      expect(await codeOf(() => app.services.backups.restore(app.superadminId, { backupId: old.id, confirmation: 'RESTAURAR' }))).toBe('NOT_FOUND')
    })
  })
})

describe('respaldos sin archivo de base y antes del asistente', () => {
  let dir: string
  beforeEach(() => {
    dir = makeTempDir('pos-backup-mem-')
  })
  afterEach(() => removeTempDir(dir))

  it('base en memoria: respalda pero no restaura', async () => {
    const clock = new FixedClock('2026-12-09T18:00:00.000Z')
    const handle = openDatabase(':memory:')
    runMigrations(handle, MIGRATIONS)
    seedDatabase(handle, clock.now().toISOString())
    const services = createServices(handle, clock, fastHasher, { dbFile: null, defaultDirectory: join(dir, 'R') })
    try {
      expect(services.backups.wantsExitBackup()).toBe(false)
      expect(await services.backups.createOnExit(null)).toBeNull()
      await services.auth.createInitialSuperadmin(SUPERADMIN)
      const id = services.ctx.repos.users.findByUsername(SUPERADMIN.username)!.id
      const b = await services.backups.createManual(id)
      expect(await codeOf(() => services.backups.restore(id, { backupId: b.id, confirmation: 'RESTAURAR' }))).toBe('CONFLICT')
    } finally {
      handle.close()
    }
  })
})

describe('runExitBackup', () => {
  const logger = () => {
    const lines: string[] = []
    const l: Logger = { info: (m) => lines.push(`I ${m}`), error: (m) => lines.push(`E ${m}`) }
    return { l, lines }
  }

  it('ok, sin nada que respaldar, error y tiempo agotado: nunca lanza', async () => {
    const a = logger()
    expect(await runExitBackup({ createOnExit: async () => ({}) as never }, 1, 1000, a.l)).toBe('ok')
    expect(a.lines).toEqual(['I Respaldo al cerrar completado'])
    expect(await runExitBackup({ createOnExit: async () => null }, null, 1000, a.l)).toBe('skipped')
    const b = logger()
    expect(await runExitBackup({ createOnExit: async () => Promise.reject(new Error('disco lleno')) }, null, 1000, b.l)).toBe('failed')
    expect(b.lines[0]).toMatch(/falló/)
    vi.useFakeTimers()
    try {
      const c = logger()
      const pending = runExitBackup({ createOnExit: () => new Promise(() => {}) }, null, 5000, c.l)
      await vi.advanceTimersByTimeAsync(5000)
      expect(await pending).toBe('timeout')
      expect(c.lines[0]).toMatch(/5 s/)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('canales IPC de respaldos', () => {
  let dir: string
  let app: FileApp
  beforeEach(async () => {
    dir = makeTempDir('pos-backup-ipc-')
    app = await createFileApp(dir)
  })
  afterEach(() => {
    app.handle.close()
    removeTempDir(dir)
  })

  it('estado, lista, crear, revisar, elegir archivo y restaurar (con reinicio)', async () => {
    const errors: string[] = []
    const logger: Logger = { info: () => {}, error: (m) => errors.push(m) }
    const session = new SessionManager(app.clock, () => 30)
    const restarted: number[] = []
    const deps: IpcDeps = {
      services: app.services,
      session,
      logger,
      system: { pickBackupFile: async () => join(dir, 'elegido.sqlite'), restartAfterRestore: () => restarted.push(1) }
    }
    const invoke = createInvoker(deps)
    const handlers = new Map(allHandlers(deps).map((d) => [d.channel, invoke(d)]))
    const ok = async <T,>(channel: string, input?: unknown): Promise<T> => {
      const r = (await handlers.get(channel)!(input)) as Result<T>
      if (!r.ok) throw new Error(`${channel}: ${r.code} ${r.message}`)
      return r.data
    }
    await ok(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    expect(await ok(IPC.backups.status)).toMatchObject({ lastBackup: null })
    const b = await ok<{ id: number }>(IPC.backups.create)
    expect(await ok<unknown[]>(IPC.backups.list)).toHaveLength(1)
    expect(await ok(IPC.backups.inspect, { backupId: b.id })).toMatchObject({ restorable: true })
    // SEC-S3-001: una ruta que no salió del diálogo se rechaza; la elegida queda aprobada.
    copyFileSync(app.services.backups.list(app.superadminId)[0]!.filePath, join(dir, 'elegido.sqlite'))
    const rejected = (await handlers.get(IPC.backups.inspect)!({ filePath: join(dir, 'elegido.sqlite') })) as Result<unknown>
    expect(rejected).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(await ok(IPC.backups.pickFile)).toBe(join(dir, 'elegido.sqlite'))
    expect(await ok(IPC.backups.inspect, { filePath: join(dir, 'elegido.sqlite') })).toMatchObject({ restorable: true })
    expect(await ok(IPC.backups.restore, { backupId: b.id, confirmation: 'RESTAURAR' })).toMatchObject({ restartRequired: true })
    expect(restarted).toEqual([1])
    expect(errors).toEqual([])

    // Sin acciones de sistema (pruebas): elegir archivo devuelve null.
    const bare = createInvoker({ ...deps, system: undefined })
    const pick = allHandlers({ ...deps, system: undefined }).find((h) => h.channel === IPC.backups.pickFile)!
    // La base ya se cerró al restaurar: la sesión no puede validarse y el canal responde con error controlado.
    expect(await bare(pick)(undefined)).toMatchObject({ ok: false })
  })
})

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '@shared/ipc'
import type { Result } from '@shared/result'
import { openDatabase, runMigrations, type DatabaseHandle } from '../../electron/database/connection'
import { seedDatabase } from '../../electron/database/seed'
import { allHandlers } from '../../electron/ipc'
import { createInvoker, type IpcDeps, type Logger } from '../../electron/ipc/handler'
import { FixedClock } from '../../electron/lib/time'
import { createServices, type Services } from '../../electron/services'
import { SessionManager } from '../../electron/session'
import { makeTempDir, removeTempDir } from '../helpers/temp-dir'
import { fastHasher, MIGRATIONS, SUPERADMIN } from '../helpers/test-app'

/**
 * BE-S3-002: en Windows, reemplazar pos_database.sqlite puede fallar de forma persistente (antivirus,
 * indexador o un explorador con el archivo abierto). Se simula ese EPERM solo para el reemplazo final.
 */
const fsControl = vi.hoisted(() => ({ failTarget: null as string | null, attempts: 0 }))

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>()
  const renameSync: typeof real.renameSync = (from, to) => {
    if (fsControl.failTarget !== null && String(to) === fsControl.failTarget) {
      fsControl.attempts++
      throw Object.assign(new Error(`EPERM: operation not permitted, rename '${String(from)}' -> '${String(to)}'`), { code: 'EPERM' })
    }
    return real.renameSync(from, to)
  }
  return { ...real, default: { ...real, renameSync }, renameSync }
})

describe('BE-S3-002: falla el reemplazo del archivo al restaurar', () => {
  let dir: string
  let dbFile: string
  let handle: DatabaseHandle
  let services: Services

  beforeEach(async () => {
    dir = makeTempDir('pos-restore-fail-')
    dbFile = join(dir, 'pos_database.sqlite')
    const clock = new FixedClock('2026-12-09T18:00:00.000Z')
    handle = openDatabase(dbFile)
    runMigrations(handle, MIGRATIONS)
    seedDatabase(handle, clock.now().toISOString())
    services = createServices(handle, clock, fastHasher, { dbFile, defaultDirectory: join(dir, 'Respaldos') })
    await services.auth.createInitialSuperadmin(SUPERADMIN)
    fsControl.failTarget = null
    fsControl.attempts = 0
  })
  afterEach(() => {
    fsControl.failTarget = null
    if (handle.sqlite.open) handle.close()
    removeTempDir(dir)
  })

  it('el canal reinicia la app, la base anterior queda intacta y no queda el staging', async () => {
    const restarts: number[] = []
    const logger: Logger = { info: () => {}, error: () => {} }
    const deps: IpcDeps = {
      services,
      session: new SessionManager(new FixedClock('2026-12-09T18:00:00.000Z'), () => 30),
      logger,
      system: { pickBackupFile: async () => null, restartAfterRestore: () => restarts.push(1) }
    }
    const invoke = createInvoker(deps)
    const handlers = new Map(allHandlers(deps).map((d) => [d.channel, invoke(d)]))
    const call = async (channel: string, input?: unknown) => (await handlers.get(channel)!(input)) as Result<{ id: number }>
    await call(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    const backup = await call(IPC.backups.create)
    if (!backup.ok) throw new Error(backup.message)
    const usersBefore = (handle.sqlite.prepare('SELECT count(*) AS n FROM users').get() as { n: number }).n

    // Un error antes de cerrar la base (confirmación inválida) no reinicia.
    expect(await call(IPC.backups.restore, { backupId: backup.data.id, confirmation: 'no' })).toMatchObject({ ok: false })
    expect(restarts).toEqual([])

    fsControl.failTarget = dbFile
    const result = await call(IPC.backups.restore, { backupId: backup.data.id, confirmation: 'RESTAURAR' })
    expect(result).toMatchObject({ ok: false, code: 'BACKUP_FAILED', message: expect.stringMatching(/se reiniciará/) })
    // Se reintentó ante el bloqueo y después se pidió el reinicio; la conexión no se reabrió.
    expect(fsControl.attempts).toBe(5)
    expect(restarts).toEqual([1])
    expect(services.backups.isRestored()).toBe(true)
    expect(handle.sqlite.open).toBe(false)
    expect(existsSync(`${dbFile}.restoring`)).toBe(false)

    // Al reiniciar se abre la base anterior, íntegra y con sus datos.
    fsControl.failTarget = null
    const reopened = openDatabase(dbFile)
    try {
      expect(reopened.sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
      expect((reopened.sqlite.prepare('SELECT count(*) AS n FROM users').get() as { n: number }).n).toBe(usersBefore)
      expect(reopened.sqlite.prepare(`SELECT 1 FROM audit_logs WHERE action = 'backup.restore_started'`).get()).toBeTruthy()
    } finally {
      reopened.close()
    }
  })
})

import { resolve } from 'node:path'
import { openDatabase, runMigrations, type DatabaseHandle } from '../../electron/database/connection'
import { seedDatabase } from '../../electron/database/seed'
import { FixedClock } from '../../electron/lib/time'
import { createServices, type ServiceExtras, type Services } from '../../electron/services'
import { createArgon2Hasher } from '../../electron/services/password'
import type { RoleKey } from '@shared/permissions'

export const MIGRATIONS = resolve(__dirname, '../../electron/database/migrations')

/** Argon2id real con costo bajo para que las pruebas sean rápidas. */
export const fastHasher = createArgon2Hasher({ memoryCost: 1024, timeCost: 1, parallelism: 1 })

export interface TestApp {
  handle: DatabaseHandle
  clock: FixedClock
  services: Services
  superadminId: number
  createUser(roleKey: RoleKey, username?: string, password?: string): Promise<number>
  close(): void
}

export const SUPERADMIN = { username: 'dueno', fullName: 'Dueño de la tienda', password: 'Secreta123' }
export const DEFAULT_PASSWORD = 'Temporal123'

/** Base SQLite en memoria con las migraciones reales y la semilla técnica. */
export function createTestDb(
  clock = new FixedClock('2026-12-09T18:00:00.000Z'),
  /** Bloque 4C: entorno de licencia y nube de la prueba. */
  extras: ServiceExtras = {}
): {
  handle: DatabaseHandle
  clock: FixedClock
  services: Services
} {
  const handle = openDatabase(':memory:')
  runMigrations(handle, MIGRATIONS)
  seedDatabase(handle, clock.now().toISOString())
  const services = createServices(handle, clock, fastHasher, undefined, null, extras)
  return { handle, clock, services }
}

/** Base lista con el Superadmin creado por el asistente inicial. */
export async function createTestApp(extras: ServiceExtras = {}, clock?: FixedClock): Promise<TestApp> {
  const { handle, clock: appClock, services } = createTestDb(clock, extras)
  const clockRef = appClock
  await services.auth.createInitialSuperadmin(SUPERADMIN)
  const superadminId = services.ctx.repos.users.findByUsername(SUPERADMIN.username)!.id
  let counter = 0
  return {
    handle,
    clock: clockRef,
    services,
    superadminId,
    async createUser(roleKey, username, password = DEFAULT_PASSWORD) {
      counter++
      const dto = await services.users.create(superadminId, {
        username: username ?? `${roleKey}${counter}`,
        fullName: `Usuario ${roleKey} ${counter}`,
        roleKey,
        temporaryPassword: password
      })
      return dto.id
    },
    close: () => handle.close()
  }
}

export function auditActions(app: { handle: DatabaseHandle }): string[] {
  return (app.handle.sqlite.prepare('SELECT action FROM audit_logs ORDER BY id').all() as Array<{ action: string }>).map(
    (r) => r.action
  )
}

export function unitId(app: { services: Services }, code: 'pza' | 'kg' | 'l'): number {
  return app.services.ctx.repos.catalog.listUnits().find((u) => u.code === code)!.id
}

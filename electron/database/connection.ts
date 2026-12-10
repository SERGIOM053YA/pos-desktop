import Database from 'better-sqlite3'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import * as schema from './schema'

export type Db = BetterSQLite3Database<typeof schema>
export type Sqlite = Database.Database

export interface DatabaseHandle {
  sqlite: Sqlite
  db: Db
  /**
   * Ejecuta `fn` en una transacción BEGIN IMMEDIATE. Si `fn` lanza, se revierte todo.
   * Llamadas anidadas se convierten en SAVEPOINT (comportamiento de better-sqlite3).
   */
  transaction<T>(fn: () => T): T
  close(): void
}

/**
 * Abre la base con los PRAGMAs de la sección 6: WAL, llaves foráneas y espera por bloqueo.
 * BE-006: si algo falla después de abrir el descriptor (archivo que no es SQLite, disco de solo
 * lectura, base cifrada...) se cierra antes de relanzar el error. En Windows un descriptor huérfano
 * bloquea el archivo (EPERM al borrarlo, moverlo o restaurar un respaldo) hasta que muere el proceso.
 */
export function openDatabase(filename: string): DatabaseHandle {
  const sqlite = new Database(filename)
  try {
    sqlite.pragma('journal_mode = WAL')
    sqlite.pragma('foreign_keys = ON')
    sqlite.pragma('busy_timeout = 5000')
    const db = drizzle(sqlite, { schema })
    return {
      sqlite,
      db,
      transaction<T>(fn: () => T): T {
        if (sqlite.inTransaction) return sqlite.transaction(fn)()
        return sqlite.transaction(fn).immediate()
      },
      close() {
        closeSqlite(sqlite)
      }
    }
  } catch (error) {
    if (sqlite.open) sqlite.close()
    throw error
  }
}

/**
 * DB-002: antes de cerrar se vuelca el WAL al archivo principal y se trunca, para que la base
 * quede autocontenida (copiable, respaldable) y no queden `-wal`/`-shm` crecidos. Un checkpoint
 * que falle (base de solo lectura, dañada u ocupada) no debe impedir el cierre: se ignora y se cierra
 * igual. Llamarlo dos veces es inocuo.
 */
export function closeSqlite(sqlite: Sqlite): void {
  if (!sqlite.open) return
  try {
    if (!sqlite.readonly) sqlite.pragma('wal_checkpoint(TRUNCATE)')
  } catch {
    // El cierre es prioritario: el WAL se recupera solo en la siguiente apertura.
  }
  sqlite.close()
}

export function runMigrations(handle: DatabaseHandle, migrationsFolder: string): void {
  migrate(handle.db, { migrationsFolder })
}

export interface IntegrityReport {
  ok: boolean
  integrity: string[]
  foreignKeyViolations: number
}

/** RNF-004: integrity_check y foreign_key_check al iniciar y en cada respaldo. */
export function checkIntegrity(sqlite: Sqlite): IntegrityReport {
  const integrity = (sqlite.pragma('integrity_check') as Array<{ integrity_check: string }>).map(
    (r) => r.integrity_check
  )
  const fk = sqlite.pragma('foreign_key_check') as unknown[]
  const ok = integrity.length === 1 && integrity[0] === 'ok' && fk.length === 0
  return { ok, integrity, foreignKeyViolations: fk.length }
}

/** Versión de esquema = etiqueta de la última migración aplicada. */
export function schemaVersion(sqlite: Sqlite): string {
  try {
    const row = sqlite
      .prepare('SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1')
      .get() as { hash: string; created_at: number } | undefined
    return row ? String(row.created_at) : '0'
  } catch {
    return '0'
  }
}

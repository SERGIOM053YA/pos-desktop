import { eq } from 'drizzle-orm'
import type { Db, Sqlite } from '../connection'
import { backups } from '../schema'

export type BackupRow = typeof backups.$inferSelect
export type NewBackupRow = typeof backups.$inferInsert

export interface BackupListRow extends BackupRow {
  userName: string | null
}

/** Historial de respaldos. Las filas se conservan aunque la retención borre el archivo. */
export class BackupRepository {
  constructor(
    private readonly db: Db,
    private readonly sqlite: Sqlite
  ) {}

  insert(values: NewBackupRow): number {
    return this.db.insert(backups).values(values).returning({ id: backups.id }).get().id
  }

  find(id: number): BackupRow | undefined {
    return this.db.select().from(backups).where(eq(backups.id, id)).get()
  }

  /** Más reciente primero. */
  list(limit: number): BackupListRow[] {
    return this.sqlite
      .prepare(
        `SELECT b.id, b.file_path AS filePath, b."trigger" AS "trigger", b.size_bytes AS sizeBytes, b.sha256,
                b.schema_version AS schemaVersion, b.integrity_ok AS integrityOk, b.user_id AS userId,
                b.created_at AS createdAt, u.full_name AS userName
         FROM backups b LEFT JOIN users u ON u.id = b.user_id
         ORDER BY b.id DESC LIMIT ?`
      )
      .all(limit)
      .map((r) => {
        const row = r as Omit<BackupListRow, 'integrityOk'> & { integrityOk: number }
        return { ...row, integrityOk: row.integrityOk === 1 }
      })
  }
}

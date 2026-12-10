import { desc, eq, sql } from 'drizzle-orm'
import type { Db } from '../connection'
import { appSettings, auditLogs, sequences } from '../schema'

export type AuditRow = typeof auditLogs.$inferSelect
export type NewAuditRow = typeof auditLogs.$inferInsert

/** Auditoría: solo inserción y lectura. No existe método de actualización ni borrado. */
export class AuditRepository {
  constructor(private readonly db: Db) {}

  insert(values: NewAuditRow): number {
    return this.db.insert(auditLogs).values(values).returning({ id: auditLogs.id }).get().id
  }

  list(limit: number, offset: number): AuditRow[] {
    return this.db.select().from(auditLogs).orderBy(desc(auditLogs.id)).limit(limit).offset(offset).all()
  }

  listByEntity(entity: string, entityId: number): AuditRow[] {
    return this.db
      .select()
      .from(auditLogs)
      .where(sql`${auditLogs.entity} = ${entity} AND ${auditLogs.entityId} = ${entityId}`)
      .orderBy(desc(auditLogs.id))
      .all()
  }
}

export class SettingsRepository {
  constructor(private readonly db: Db) {}

  all(): Array<{ key: string; value: string }> {
    return this.db.select({ key: appSettings.key, value: appSettings.value }).from(appSettings).all()
  }

  get(key: string): string | undefined {
    return this.db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, key)).get()?.value
  }

  set(key: string, value: string, userId: number | null, nowIso: string): void {
    this.db
      .insert(appSettings)
      .values({ key, value, updatedBy: userId, updatedAt: nowIso })
      .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedBy: userId, updatedAt: nowIso } })
      .run()
  }
}

export class SequenceRepository {
  constructor(private readonly db: Db) {}

  /**
   * Incrementa y devuelve el siguiente valor. Debe llamarse dentro de la transacción del documento:
   * si la transacción se revierte, el valor también, y el folio queda sin huecos (RN-025).
   */
  next(name: string): number {
    const row = this.db
      .update(sequences)
      .set({ lastValue: sql`${sequences.lastValue} + 1` })
      .where(eq(sequences.name, name))
      .returning({ value: sequences.lastValue })
      .get()
    if (!row) throw new Error(`Secuencia ${name} no existe`)
    return row.value
  }

  current(name: string): number {
    return this.db.select({ v: sequences.lastValue }).from(sequences).where(eq(sequences.name, name)).get()?.v ?? 0
  }
}

import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { users } from './security'

/** Solo inserción: los triggers de la migración 0001 rechazan UPDATE y DELETE (RN-024). */
export const auditLogs = sqliteTable(
  'audit_logs',
  {
    id: integer('id').primaryKey(),
    /** NULL solo en el asistente inicial. */
    userId: integer('user_id').references(() => users.id),
    authorizedBy: integer('authorized_by').references(() => users.id),
    action: text('action').notNull(),
    module: text('module').notNull(),
    entity: text('entity').notNull(),
    entityId: integer('entity_id'),
    oldData: text('old_data'),
    newData: text('new_data'),
    reason: text('reason'),
    createdAt: text('created_at').notNull()
  },
  (t) => [
    index('idx_audit_entity').on(t.entity, t.entityId),
    index('idx_audit_date').on(t.createdAt),
    check('audit_logs_old_data_check', sql`old_data IS NULL OR json_valid(old_data)`),
    check('audit_logs_new_data_check', sql`new_data IS NULL OR json_valid(new_data)`)
  ]
)

export const appSettings = sqliteTable(
  'app_settings',
  {
    key: text('key').primaryKey(),
    value: text('value').notNull(),
    updatedBy: integer('updated_by').references(() => users.id),
    updatedAt: text('updated_at').notNull()
  },
  () => [check('app_settings_value_check', sql`json_valid(value)`)]
)

export const sequences = sqliteTable('sequences', {
  name: text('name').primaryKey(),
  lastValue: integer('last_value').notNull().default(0)
})

export const backups = sqliteTable(
  'backups',
  {
    id: integer('id').primaryKey(),
    filePath: text('file_path').notNull(),
    trigger: text('trigger', { enum: ['manual', 'on_exit', 'pre_restore'] }).notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    sha256: text('sha256').notNull(),
    schemaVersion: text('schema_version').notNull(),
    integrityOk: integer('integrity_ok', { mode: 'boolean' }).notNull(),
    userId: integer('user_id').references(() => users.id),
    createdAt: text('created_at').notNull()
  },
  () => [
    check('backups_trigger_check', sql`"trigger" IN ('manual','on_exit','pre_restore')`),
    check('backups_integrity_check', sql`integrity_ok IN (0,1)`)
  ]
)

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
    trigger: text('trigger', { enum: ['manual', 'on_exit', 'pre_restore', 'cash_close'] }).notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    sha256: text('sha256').notNull(),
    schemaVersion: text('schema_version').notNull(),
    integrityOk: integer('integrity_ok', { mode: 'boolean' }).notNull(),
    userId: integer('user_id').references(() => users.id),
    createdAt: text('created_at').notNull(),
    /** Bloque 4C: estado de la copia cifrada en la nube (WebDAV). NULL = solo local. */
    cloudStatus: text('cloud_status', { enum: ['pending', 'uploaded', 'error'] }),
    cloudUploadedAt: text('cloud_uploaded_at'),
    cloudRemotePath: text('cloud_remote_path'),
    cloudError: text('cloud_error')
  },
  () => [
    check('backups_trigger_check', sql`"trigger" IN ('manual','on_exit','pre_restore','cash_close')`),
    check('backups_integrity_check', sql`integrity_ok IN (0,1)`),
    check('backups_cloud_status_check', sql`cloud_status IS NULL OR cloud_status IN ('pending','uploaded','error')`)
  ]
)

/**
 * Bloque 4C: estado de la licencia (una sola fila, id = 1). La licencia firmada se vuelve a verificar con
 * Ed25519 en cada lectura: guardarla aquí no la hace válida. `last_seen_at` es la marca monotónica contra
 * retrocesos del reloj; `trial_started_at` inicia la prueba de 30 días.
 */
export const licenseState = sqliteTable(
  'license_state',
  {
    id: integer('id').primaryKey(),
    licenseToken: text('license_token'),
    trialStartedAt: text('trial_started_at').notNull(),
    trialMachineId: text('trial_machine_id').notNull(),
    lastSeenAt: text('last_seen_at').notNull(),
    /** Última hora leída tal cual (sin máximo): mide cada retroceso del reloj. */
    lastObservedAt: text('last_observed_at'),
    /** Retroceso acumulado del reloj (ms): muchos atrasos pequeños también delatan manipulación. */
    rollbackMs: integer('rollback_ms').notNull().default(0),
    /** Tras un ajuste de reloj firmado por el dueño, la actividad con id ≤ a estos se ignora como referencia. */
    activityFloorAuditId: integer('activity_floor_audit_id').notNull().default(0),
    activityFloorSaleId: integer('activity_floor_sale_id').notNull().default(0),
    /** Emisión del último ajuste de reloj aplicado: uno igual o anterior se rechaza (no se puede reutilizar). */
    lastResetIssuedAt: text('last_reset_issued_at'),
    updatedAt: text('updated_at').notNull()
  },
  () => [check('license_state_singleton_check', sql`id = 1`)]
)

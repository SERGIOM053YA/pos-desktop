import { sql } from 'drizzle-orm'
import { check, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const roles = sqliteTable(
  'roles',
  {
    id: integer('id').primaryKey(),
    key: text('key', { enum: ['superadmin', 'admin', 'seller'] }).notNull().unique(),
    name: text('name').notNull()
  },
  () => [check('roles_key_check', sql`"key" IN ('superadmin','admin','seller')`)]
)

export const permissions = sqliteTable('permissions', {
  id: integer('id').primaryKey(),
  key: text('key').notNull().unique(),
  module: text('module').notNull(),
  description: text('description').notNull()
})

export const rolePermissions = sqliteTable(
  'role_permissions',
  {
    roleId: integer('role_id')
      .notNull()
      .references(() => roles.id),
    permissionId: integer('permission_id')
      .notNull()
      .references(() => permissions.id)
  },
  (t) => [primaryKey({ columns: [t.roleId, t.permissionId] })]
)

export const users = sqliteTable(
  'users',
  {
    id: integer('id').primaryKey(),
    // COLLATE NOCASE se agrega en la migración 0000 (Drizzle no lo expresa en el esquema).
    username: text('username').notNull().unique(),
    fullName: text('full_name').notNull(),
    passwordHash: text('password_hash').notNull(),
    recoveryCodeHash: text('recovery_code_hash'),
    roleId: integer('role_id')
      .notNull()
      .references(() => roles.id),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    mustChangePassword: integer('must_change_password', { mode: 'boolean' }).notNull().default(false),
    failedAttempts: integer('failed_attempts').notNull().default(0),
    lockedUntil: text('locked_until'),
    lastLoginAt: text('last_login_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull()
  },
  () => [
    check('users_is_active_check', sql`is_active IN (0,1)`),
    check('users_must_change_check', sql`must_change_password IN (0,1)`),
    check('users_failed_attempts_check', sql`failed_attempts >= 0`)
  ]
)

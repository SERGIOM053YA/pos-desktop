import { asc, eq, inArray } from 'drizzle-orm'
import type { RoleKey } from '@shared/permissions'
import type { Db } from '../connection'
import { permissions, rolePermissions, roles, users } from '../schema'

export type RoleRow = typeof roles.$inferSelect
export type PermissionRow = typeof permissions.$inferSelect

/** Acceso a roles, permisos y role_permissions. */
export class RoleRepository {
  constructor(private readonly db: Db) {}

  listRoles(): RoleRow[] {
    return this.db.select().from(roles).orderBy(asc(roles.id)).all()
  }

  findByKey(key: RoleKey): RoleRow | undefined {
    return this.db.select().from(roles).where(eq(roles.key, key)).get()
  }

  listPermissions(): PermissionRow[] {
    return this.db.select().from(permissions).orderBy(asc(permissions.module), asc(permissions.key)).all()
  }

  permissionKeysForRole(roleId: number): string[] {
    return this.db
      .select({ key: permissions.key })
      .from(rolePermissions)
      .innerJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
      .where(eq(rolePermissions.roleId, roleId))
      .all()
      .map((r) => r.key)
  }

  permissionKeysForUser(userId: number): string[] {
    return this.db
      .select({ key: permissions.key })
      .from(users)
      .innerJoin(rolePermissions, eq(rolePermissions.roleId, users.roleId))
      .innerJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
      .where(eq(users.id, userId))
      .all()
      .map((r) => r.key)
  }

  permissionIdsByKeys(keys: string[]): Map<string, number> {
    if (keys.length === 0) return new Map()
    const rows = this.db.select({ id: permissions.id, key: permissions.key }).from(permissions).where(inArray(permissions.key, keys)).all()
    return new Map(rows.map((r) => [r.key, r.id]))
  }

  replaceRolePermissions(roleId: number, permissionIds: number[]): void {
    this.db.delete(rolePermissions).where(eq(rolePermissions.roleId, roleId)).run()
    if (permissionIds.length > 0) {
      this.db
        .insert(rolePermissions)
        .values(permissionIds.map((permissionId) => ({ roleId, permissionId })))
        .run()
    }
  }
}

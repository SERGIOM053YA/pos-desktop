import { and, asc, eq, sql } from 'drizzle-orm'
import type { RoleKey } from '@shared/permissions'
import type { Db } from '../connection'
import { roles, users } from '../schema'

export type UserRow = typeof users.$inferSelect
export type NewUserRow = typeof users.$inferInsert
export type UserWithRole = UserRow & { roleKey: RoleKey; roleName: string }

const withRoleColumns = {
  id: users.id,
  username: users.username,
  fullName: users.fullName,
  passwordHash: users.passwordHash,
  recoveryCodeHash: users.recoveryCodeHash,
  roleId: users.roleId,
  isActive: users.isActive,
  mustChangePassword: users.mustChangePassword,
  failedAttempts: users.failedAttempts,
  lockedUntil: users.lockedUntil,
  lastLoginAt: users.lastLoginAt,
  createdAt: users.createdAt,
  updatedAt: users.updatedAt,
  roleKey: roles.key,
  roleName: roles.name
}

/** Acceso a la tabla users. Sin reglas de negocio. */
export class UserRepository {
  constructor(private readonly db: Db) {}

  count(): number {
    const row = this.db.select({ n: sql<number>`count(*)` }).from(users).get()
    return row?.n ?? 0
  }

  findById(id: number): UserWithRole | undefined {
    return this.db.select(withRoleColumns).from(users).innerJoin(roles, eq(roles.id, users.roleId)).where(eq(users.id, id)).get()
  }

  /** La columna username es COLLATE NOCASE: la búsqueda no distingue mayúsculas. */
  findByUsername(username: string): UserWithRole | undefined {
    return this.db
      .select(withRoleColumns)
      .from(users)
      .innerJoin(roles, eq(roles.id, users.roleId))
      .where(eq(users.username, username))
      .get()
  }

  list(): UserWithRole[] {
    return this.db
      .select(withRoleColumns)
      .from(users)
      .innerJoin(roles, eq(roles.id, users.roleId))
      .orderBy(asc(users.fullName))
      .all()
  }

  insert(values: NewUserRow): UserRow {
    return this.db.insert(users).values(values).returning().get()
  }

  update(id: number, patch: Partial<NewUserRow>): void {
    this.db.update(users).set(patch).where(eq(users.id, id)).run()
  }

  countActiveByRole(roleId: number): number {
    const row = this.db
      .select({ n: sql<number>`count(*)` })
      .from(users)
      .where(and(eq(users.roleId, roleId), eq(users.isActive, true)))
      .get()
    return row?.n ?? 0
  }
}

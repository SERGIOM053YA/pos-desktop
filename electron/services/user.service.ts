import { ROLE_NAMES, SUPERADMIN_ONLY, type RoleKey } from '@shared/permissions'
import { createUserSchema, resetPasswordSchema, setRolePermissionsSchema, setUserActiveSchema, updateUserSchema } from '@shared/schemas'
import { PERMISSIONS } from '@shared/permissions'
import type { PermissionDto, RoleDto, UserDto } from '@shared/types'
import type { UserWithRole } from '../database/repositories/user.repository'
import type { AccessService, Actor } from './access.service'
import type { AuditService } from './audit.service'
import type { ServiceContext } from './context'
import { AppError, forbidden, notFound, validation } from './errors'

const toDto = (u: UserWithRole): UserDto => ({
  id: u.id,
  username: u.username,
  fullName: u.fullName,
  roleKey: u.roleKey,
  roleName: ROLE_NAMES[u.roleKey],
  isActive: u.isActive,
  mustChangePassword: u.mustChangePassword,
  lockedUntil: u.lockedUntil,
  lastLoginAt: u.lastLoginAt,
  createdAt: u.createdAt
})

/**
 * Usuarios (RF-001, RF-002). Reglas de jerarquía:
 * - Superadmin: solo otro Superadmin lo administra.
 * - Administrador: requiere users.manage_admins (solo Superadmin por defecto).
 * - Vendedor: requiere users.manage o users.manage_admins.
 */
export class UserService {
  constructor(
    private readonly ctx: ServiceContext,
    private readonly access: AccessService,
    private readonly audit: AuditService
  ) {}

  private assertCanManageRole(actor: Actor, roleKey: RoleKey): void {
    if (roleKey === 'superadmin' && actor.roleKey !== 'superadmin') {
      throw forbidden('Solo un Superadmin puede administrar a otro Superadmin')
    }
    if (roleKey === 'admin' && !actor.permissions.has('users.manage_admins')) {
      throw forbidden('No puedes administrar usuarios con rol Administrador')
    }
    if (roleKey === 'seller' && !actor.permissions.has('users.manage') && !actor.permissions.has('users.manage_admins')) {
      throw forbidden('No puedes administrar usuarios')
    }
  }

  private managerActor(actorId: number): Actor {
    return this.access.requireAny(actorId, ['users.manage', 'users.manage_admins'])
  }

  private getUser(userId: number): UserWithRole {
    const user = this.ctx.repos.users.findById(userId)
    if (!user) throw notFound('El usuario')
    return user
  }

  /** Un Superadmin activo debe existir siempre. */
  private assertNotLastSuperadmin(user: UserWithRole): void {
    if (user.roleKey === 'superadmin' && user.isActive && this.ctx.repos.users.countActiveByRole(user.roleId) <= 1) {
      throw new AppError('CONFLICT', 'Debe quedar al menos un Superadmin activo')
    }
  }

  list(actorId: number): UserDto[] {
    this.access.require(actorId, 'users.view')
    return this.ctx.repos.users.list().map(toDto)
  }

  async create(actorId: number, input: unknown): Promise<UserDto> {
    const data = createUserSchema.parse(input)
    const actor = this.managerActor(actorId)
    this.assertCanManageRole(actor, data.roleKey)
    if (this.ctx.repos.users.findByUsername(data.username)) {
      throw new AppError('CONFLICT', 'Ese nombre de usuario ya existe', { username: 'En uso' })
    }
    const passwordHash = await this.ctx.hasher.hash(data.temporaryPassword)
    const now = this.ctx.clock.now().toISOString()
    const id = this.ctx.handle.transaction(() => {
      const role = this.ctx.repos.roles.findByKey(data.roleKey)!
      if (this.ctx.repos.users.findByUsername(data.username)) {
        throw new AppError('CONFLICT', 'Ese nombre de usuario ya existe', { username: 'En uso' })
      }
      const user = this.ctx.repos.users.insert({
        username: data.username,
        fullName: data.fullName,
        passwordHash,
        roleId: role.id,
        isActive: true,
        mustChangePassword: true,
        createdAt: now,
        updatedAt: now
      })
      this.audit.log({
        userId: actor.userId,
        action: 'user.created',
        module: 'users',
        entity: 'users',
        entityId: user.id,
        newData: { username: user.username, fullName: user.fullName, role: data.roleKey }
      })
      return user.id
    })
    return toDto(this.getUser(id))
  }

  update(actorId: number, input: unknown): UserDto {
    const data = updateUserSchema.parse(input)
    const actor = this.managerActor(actorId)
    const user = this.getUser(data.userId)
    this.assertCanManageRole(actor, user.roleKey)
    const roleChanges = data.roleKey !== undefined && data.roleKey !== user.roleKey
    if (roleChanges) {
      this.assertCanManageRole(actor, data.roleKey!)
      if (user.id === actor.userId) throw forbidden('No puedes cambiar tu propio rol')
    }
    const now = this.ctx.clock.now().toISOString()
    this.ctx.handle.transaction(() => {
      // BE-005: la regla del último Superadmin se evalúa con datos leídos dentro de la transacción.
      // El cambio de rol y los permisos también se deciden con el rol vigente: si otra sesión lo
      // cambió en la ventana, la bitácora no registra un cambio que no ocurrió.
      const current = this.getUser(user.id)
      this.assertCanManageRole(actor, current.roleKey)
      const roleChangesNow = data.roleKey !== undefined && data.roleKey !== current.roleKey
      const patch: { fullName?: string; roleId?: number; recoveryCodeHash?: null; updatedAt: string } = { updatedAt: now }
      if (data.fullName) patch.fullName = data.fullName
      if (roleChangesNow) {
        this.assertCanManageRole(actor, data.roleKey!)
        if (current.id === actor.userId) throw forbidden('No puedes cambiar tu propio rol')
        this.assertNotLastSuperadmin(current)
        patch.roleId = this.ctx.repos.roles.findByKey(data.roleKey!)!.id
        // SEC-002: quien deja de ser Superadmin pierde su código de recuperación.
        if (current.roleKey === 'superadmin') patch.recoveryCodeHash = null
      }
      this.ctx.repos.users.update(user.id, patch)
      this.audit.log({
        userId: actor.userId,
        action: 'user.updated',
        module: 'users',
        entity: 'users',
        entityId: user.id,
        oldData: { fullName: current.fullName, role: current.roleKey },
        newData: { fullName: data.fullName ?? current.fullName, role: data.roleKey ?? current.roleKey }
      })
    })
    return toDto(this.getUser(user.id))
  }

  setActive(actorId: number, input: unknown): UserDto {
    const data = setUserActiveSchema.parse(input)
    const actor = this.managerActor(actorId)
    const user = this.getUser(data.userId)
    this.assertCanManageRole(actor, user.roleKey)
    if (!data.active && user.id === actor.userId) throw forbidden('No puedes desactivar tu propio usuario')
    const now = this.ctx.clock.now().toISOString()
    this.ctx.handle.transaction(() => {
      // BE-005: estado fresco dentro de la transacción para que dos desactivaciones simultáneas
      // no dejen el sistema sin Superadmin activo.
      const current = this.getUser(user.id)
      if (!data.active) this.assertNotLastSuperadmin(current)
      if (current.isActive === data.active) return
      // SEC-002: al desactivar se invalida el código de recuperación; si no, el usuario podría
      // reactivarse solo con «Recuperar Superadmin».
      this.ctx.repos.users.update(
        user.id,
        data.active ? { isActive: true, updatedAt: now } : { isActive: false, recoveryCodeHash: null, updatedAt: now }
      )
      this.audit.log({
        userId: actor.userId,
        action: data.active ? 'user.activated' : 'user.deactivated',
        module: 'users',
        entity: 'users',
        entityId: user.id,
        oldData: { isActive: current.isActive },
        newData: { isActive: data.active }
      })
    })
    return toDto(this.getUser(user.id))
  }

  /** Recuperación administrativa: contraseña temporal y cambio obligatorio al entrar. También desbloquea. */
  async resetPassword(actorId: number, input: unknown): Promise<UserDto> {
    const data = resetPasswordSchema.parse(input)
    const actor = this.managerActor(actorId)
    const user = this.getUser(data.userId)
    this.assertCanManageRole(actor, user.roleKey)
    if (user.id === actor.userId) throw forbidden('Usa «Cambiar contraseña» para tu propio usuario')
    const passwordHash = await this.ctx.hasher.hash(data.temporaryPassword)
    const now = this.ctx.clock.now().toISOString()
    this.ctx.handle.transaction(() => {
      this.ctx.repos.users.update(user.id, {
        passwordHash,
        mustChangePassword: true,
        failedAttempts: 0,
        lockedUntil: null,
        updatedAt: now
      })
      this.audit.log({
        userId: actor.userId,
        action: 'user.password_reset',
        module: 'users',
        entity: 'users',
        entityId: user.id
      })
    })
    return toDto(this.getUser(user.id))
  }

  unlock(actorId: number, userId: number): UserDto {
    const actor = this.managerActor(actorId)
    const user = this.getUser(userId)
    this.assertCanManageRole(actor, user.roleKey)
    const now = this.ctx.clock.now().toISOString()
    this.ctx.handle.transaction(() => {
      this.ctx.repos.users.update(user.id, { failedAttempts: 0, lockedUntil: null, updatedAt: now })
      this.audit.log({ userId: actor.userId, action: 'user.unlocked', module: 'users', entity: 'users', entityId: user.id })
    })
    return toDto(this.getUser(user.id))
  }

  // --- Roles y permisos ---

  listPermissions(actorId: number): PermissionDto[] {
    this.access.requireAny(actorId, ['roles.manage', 'users.view'])
    return PERMISSIONS.map((p) => ({
      key: p.key,
      module: p.module,
      description: p.description,
      superadminOnly: SUPERADMIN_ONLY.has(p.key)
    }))
  }

  listRoles(actorId: number): RoleDto[] {
    const actor = this.access.requireAny(actorId, ['roles.manage', 'users.view'])
    return this.ctx.repos.roles.listRoles().map((r) => ({
      id: r.id,
      key: r.key,
      name: ROLE_NAMES[r.key],
      permissions: this.ctx.repos.roles.permissionKeysForRole(r.id) as RoleDto['permissions'],
      editable: r.key !== 'superadmin' && actor.permissions.has('roles.manage')
    }))
  }

  /** RF-002: el Superadmin modifica permisos de los roles, excepto los del propio Superadmin. */
  setRolePermissions(actorId: number, input: unknown): RoleDto {
    const data = setRolePermissionsSchema.parse(input)
    const actor = this.access.require(actorId, 'roles.manage')
    if (data.roleKey === 'superadmin') throw forbidden('Los permisos del Superadmin no se pueden modificar')
    const keys = [...new Set(data.permissionKeys)]
    const restricted = keys.filter((k) => SUPERADMIN_ONLY.has(k))
    if (restricted.length > 0) {
      throw validation(`Estos permisos son exclusivos del Superadmin: ${restricted.join(', ')}`)
    }
    const role = this.ctx.repos.roles.findByKey(data.roleKey)
    if (!role) throw notFound('El rol')
    const ids = this.ctx.repos.roles.permissionIdsByKeys(keys)
    const before = this.ctx.repos.roles.permissionKeysForRole(role.id).sort()
    this.ctx.handle.transaction(() => {
      this.ctx.repos.roles.replaceRolePermissions(role.id, keys.map((k) => ids.get(k)!))
      this.audit.log({
        userId: actor.userId,
        action: 'role.permissions_changed',
        module: 'users',
        entity: 'roles',
        entityId: role.id,
        oldData: { permissions: before },
        newData: { permissions: [...keys].sort() }
      })
    })
    return this.listRoles(actorId).find((r) => r.id === role.id)!
  }
}

import type { PermissionKey, RoleKey } from '@shared/permissions'
import type { ServiceContext } from './context'
import { AppError, forbidden } from './errors'

/** Usuario que ejecuta la acción, con sus permisos leídos de la base en ese momento. */
export interface Actor {
  userId: number
  username: string
  fullName: string
  roleId: number
  roleKey: RoleKey
  roleName: string
  permissions: ReadonlySet<string>
}

/**
 * Verificación de permisos en el Main Process (RNF-002). Los permisos se leen de la base en cada
 * llamada: si el Superadmin quita un permiso o desactiva al usuario, el cambio aplica de inmediato.
 */
export class AccessService {
  constructor(private readonly ctx: ServiceContext) {}

  actor(userId: number): Actor {
    const user = this.ctx.repos.users.findById(userId)
    if (!user || !user.isActive) throw new AppError('UNAUTHENTICATED', 'La sesión ya no es válida')
    return {
      userId: user.id,
      username: user.username,
      fullName: user.fullName,
      roleId: user.roleId,
      roleKey: user.roleKey,
      roleName: user.roleName,
      permissions: new Set(this.ctx.repos.roles.permissionKeysForUser(user.id))
    }
  }

  /** Devuelve el actor si tiene el permiso; si no, lanza FORBIDDEN. */
  require(userId: number, permission: PermissionKey): Actor {
    const actor = this.actor(userId)
    if (!actor.permissions.has(permission)) throw forbidden()
    return actor
  }

  /** Igual que require, pero basta con uno de los permisos. */
  requireAny(userId: number, permissions: PermissionKey[]): Actor {
    const actor = this.actor(userId)
    if (!permissions.some((p) => actor.permissions.has(p))) throw forbidden()
    return actor
  }

  can(actor: Actor, permission: PermissionKey): boolean {
    return actor.permissions.has(permission)
  }
}

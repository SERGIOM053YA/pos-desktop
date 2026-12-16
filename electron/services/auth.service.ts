import { ROLE_NAMES, type PermissionKey } from '@shared/permissions'
import { changePasswordSchema, loginSchema, recoverSchema, setupSchema } from '@shared/schemas'
import type { SessionInfo, SetupResult } from '@shared/types'
import type { UserWithRole } from '../database/repositories/user.repository'
import type { AccessService } from './access.service'
import type { AuditService } from './audit.service'
import type { ServiceContext } from './context'
import { AppError, validation } from './errors'
import { generateRecoveryCode, normalizeRecoveryCode } from './password'
import type { SettingsService } from './settings.service'

/** Hash fijo para igualar tiempos cuando el usuario no existe y no revelar qué usuarios hay. */
let dummyHash: Promise<string> | null = null

/**
 * RF-001: asistente inicial, inicio de sesión con bloqueo temporal, cambio de contraseña
 * y recuperación del Superadmin con código de un solo uso.
 */
export class AuthService {
  constructor(
    private readonly ctx: ServiceContext,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService
  ) {}

  private nowIso(): string {
    return this.ctx.clock.now().toISOString()
  }

  isSetupRequired(): boolean {
    return this.ctx.repos.users.count() === 0
  }

  /** CA-002: crea el primer Superadmin y devuelve el código de recuperación una sola vez. */
  async createInitialSuperadmin(input: unknown): Promise<SetupResult> {
    const data = setupSchema.parse(input)
    if (!this.isSetupRequired()) throw new AppError('SETUP_ALREADY_DONE', 'El sistema ya tiene usuarios')
    const recoveryCode = generateRecoveryCode()
    const [passwordHash, recoveryCodeHash] = await Promise.all([
      this.ctx.hasher.hash(data.password),
      this.ctx.hasher.hash(normalizeRecoveryCode(recoveryCode))
    ])
    const now = this.nowIso()
    this.ctx.handle.transaction(() => {
      // Se vuelve a verificar dentro de la transacción: dos asistentes simultáneos no crean dos Superadmin.
      if (!this.isSetupRequired()) throw new AppError('SETUP_ALREADY_DONE', 'El sistema ya tiene usuarios')
      const role = this.ctx.repos.roles.findByKey('superadmin')
      if (!role) throw new AppError('INTERNAL', 'La semilla de roles no se aplicó')
      const user = this.ctx.repos.users.insert({
        username: data.username,
        fullName: data.fullName,
        passwordHash,
        recoveryCodeHash,
        roleId: role.id,
        isActive: true,
        mustChangePassword: false,
        createdAt: now,
        updatedAt: now
      })
      this.audit.log({
        userId: null,
        action: 'setup.superadmin_created',
        module: 'users',
        entity: 'users',
        entityId: user.id,
        newData: { username: user.username, fullName: user.fullName, role: 'superadmin' }
      })
    })
    return { username: data.username, recoveryCode }
  }

  sessionInfo(userId: number): SessionInfo {
    const actor = this.access.actor(userId)
    const user = this.ctx.repos.users.findById(userId)!
    return {
      userId: actor.userId,
      username: actor.username,
      fullName: actor.fullName,
      roleKey: actor.roleKey,
      roleName: ROLE_NAMES[actor.roleKey],
      permissions: [...actor.permissions] as PermissionKey[],
      mustChangePassword: user.mustChangePassword,
      idleTimeoutMinutes: this.settings.get('auth.idle_timeout_minutes'),
      timezone: this.settings.get('app.timezone')
    }
  }

  private isLocked(user: UserWithRole, now: Date): boolean {
    return user.lockedUntil !== null && new Date(user.lockedUntil).getTime() > now.getTime()
  }

  private lockedError(user: UserWithRole, now: Date): AppError {
    const minutes = Math.max(1, Math.ceil((new Date(user.lockedUntil!).getTime() - now.getTime()) / 60_000))
    return new AppError('ACCOUNT_LOCKED', `Usuario bloqueado por intentos fallidos. Intenta de nuevo en ${minutes} min.`)
  }

  /** Registra un intento fallido y bloquea al llegar al máximo configurado. */
  private registerFailure(user: UserWithRole, action: string): void {
    const max = this.settings.get('auth.max_failed_attempts')
    const lockMinutes = this.settings.get('auth.lock_minutes')
    const now = this.ctx.clock.now()
    const attempts = user.failedAttempts + 1
    this.ctx.handle.transaction(() => {
      if (attempts >= max) {
        const lockedUntil = new Date(now.getTime() + lockMinutes * 60_000).toISOString()
        this.ctx.repos.users.update(user.id, { failedAttempts: 0, lockedUntil, updatedAt: now.toISOString() })
        this.audit.log({
          userId: user.id,
          action: 'auth.locked',
          module: 'auth',
          entity: 'users',
          entityId: user.id,
          newData: { lockedUntil, attempts }
        })
      } else {
        this.ctx.repos.users.update(user.id, { failedAttempts: attempts, updatedAt: now.toISOString() })
        this.audit.log({ userId: user.id, action, module: 'auth', entity: 'users', entityId: user.id, newData: { attempts } })
      }
    })
  }

  private async fakeVerify(password: string): Promise<void> {
    dummyHash ??= this.ctx.hasher.hash('usuario-inexistente-0')
    await this.ctx.hasher.verify(await dummyHash, password)
  }

  /** Inicio de sesión. Devuelve la sesión; la identidad queda solo en el Main Process. */
  async login(input: unknown): Promise<SessionInfo> {
    const { username, password } = loginSchema.parse(input)
    const user = this.ctx.repos.users.findByUsername(username)
    if (!user) {
      await this.fakeVerify(password)
      throw new AppError('INVALID_CREDENTIALS', 'Usuario o contraseña incorrectos')
    }
    const now = this.ctx.clock.now()
    if (this.isLocked(user, now)) throw this.lockedError(user, now)
    const valid = await this.ctx.hasher.verify(user.passwordHash, password)
    // Se relee: otro intento pudo modificar el contador mientras se verificaba el hash.
    const fresh = this.ctx.repos.users.findById(user.id)!
    if (!valid) {
      this.registerFailure(fresh, 'auth.login_failed')
      throw new AppError('INVALID_CREDENTIALS', 'Usuario o contraseña incorrectos')
    }
    if (!fresh.isActive) throw new AppError('USER_INACTIVE', 'El usuario está desactivado. Consulta a un administrador.')
    // CONF-004: un hash heredado (Argon2id) se sustituye por scrypt en cuanto la contraseña se confirma.
    // Solo si el hash no cambió desde que se verificó (p. ej. un cambio de contraseña simultáneo).
    const verifiedHash = user.passwordHash
    const rehashed =
      fresh.passwordHash === verifiedHash && this.ctx.hasher.needsRehash(verifiedHash) ? await this.ctx.hasher.hash(password) : null
    this.ctx.handle.transaction(() => {
      const stillSame = rehashed !== null && this.ctx.repos.users.findById(user.id)?.passwordHash === verifiedHash
      this.ctx.repos.users.update(user.id, {
        ...(stillSame ? { passwordHash: rehashed } : {}),
        failedAttempts: 0,
        lockedUntil: null,
        lastLoginAt: now.toISOString(),
        updatedAt: now.toISOString()
      })
      this.audit.log({ userId: user.id, action: 'auth.login', module: 'auth', entity: 'users', entityId: user.id })
    })
    return this.sessionInfo(user.id)
  }

  logout(userId: number, reason: 'manual' | 'idle'): void {
    this.audit.log({
      userId,
      action: reason === 'idle' ? 'auth.logout_idle' : 'auth.logout',
      module: 'auth',
      entity: 'users',
      entityId: userId
    })
  }

  /** Cambio de contraseña propio: exige la actual y apaga la obligación de cambiarla. */
  async changePassword(userId: number, input: unknown): Promise<SessionInfo> {
    const data = changePasswordSchema.parse(input)
    this.access.actor(userId)
    const user = this.ctx.repos.users.findById(userId)!
    if (!(await this.ctx.hasher.verify(user.passwordHash, data.currentPassword))) {
      throw validation('La contraseña actual no es correcta', { currentPassword: 'Incorrecta' })
    }
    if (await this.ctx.hasher.verify(user.passwordHash, data.newPassword)) {
      throw validation('La nueva contraseña debe ser distinta de la actual', { newPassword: 'Repetida' })
    }
    const passwordHash = await this.ctx.hasher.hash(data.newPassword)
    const now = this.nowIso()
    this.ctx.handle.transaction(() => {
      this.ctx.repos.users.update(userId, { passwordHash, mustChangePassword: false, updatedAt: now })
      this.audit.log({ userId, action: 'auth.password_changed', module: 'auth', entity: 'users', entityId: userId })
    })
    return this.sessionInfo(userId)
  }

  /**
   * Recuperación del Superadmin con el código impreso. El código usado se invalida y se entrega
   * uno nuevo, que también se muestra una sola vez. Los intentos fallidos cuentan para el bloqueo.
   */
  async recoverSuperadmin(input: unknown): Promise<SetupResult> {
    const data = recoverSchema.parse(input)
    const user = this.ctx.repos.users.findByUsername(data.username)
    const generic = new AppError('INVALID_CREDENTIALS', 'Usuario o código de recuperación incorrectos')
    if (!user || user.roleKey !== 'superadmin' || !user.recoveryCodeHash) {
      await this.fakeVerify(data.recoveryCode)
      throw generic
    }
    const now = this.ctx.clock.now()
    if (this.isLocked(user, now)) throw this.lockedError(user, now)
    const valid = await this.ctx.hasher.verify(user.recoveryCodeHash, normalizeRecoveryCode(data.recoveryCode))
    if (!valid) {
      this.registerFailure(this.ctx.repos.users.findById(user.id)!, 'auth.recovery_failed')
      throw generic
    }
    // SEC-002: un Superadmin desactivado solo puede recuperarse si no queda ningún otro Superadmin
    // activo (bloqueo total real). Si hay otro, debe ser ese quien lo reactive.
    if (this.recoveryBlockedForInactive(user)) throw this.inactiveRecoveryError(user)
    const newCode = generateRecoveryCode()
    const [passwordHash, recoveryCodeHash] = await Promise.all([
      this.ctx.hasher.hash(data.newPassword),
      this.ctx.hasher.hash(normalizeRecoveryCode(newCode))
    ])
    // Si entre la verificación del código y la transacción alguien desactiva la cuenta, se rechaza
    // igual; la auditoría del rechazo se escribe fuera de la transacción para que no se revierta.
    let deniedInactive = false
    try {
      this.recoverInTransaction(user, generic, passwordHash, recoveryCodeHash, now, () => {
        deniedInactive = true
      })
    } catch (error) {
      if (deniedInactive) throw this.inactiveRecoveryError(user)
      throw error
    }
    return { username: user.username, recoveryCode: newCode }
  }

  private recoverInTransaction(
    user: UserWithRole,
    generic: AppError,
    passwordHash: string,
    recoveryCodeHash: string,
    now: Date,
    onDeniedInactive: () => void
  ): void {
    this.ctx.handle.transaction(() => {
      // Si el código cambió mientras se verificaba (doble uso simultáneo), se rechaza.
      const current = this.ctx.repos.users.findById(user.id)!
      if (current.recoveryCodeHash !== user.recoveryCodeHash) throw generic
      if (this.recoveryBlockedForInactive(current)) {
        onDeniedInactive()
        throw generic
      }
      this.ctx.repos.users.update(user.id, {
        passwordHash,
        recoveryCodeHash,
        isActive: true,
        mustChangePassword: false,
        failedAttempts: 0,
        lockedUntil: null,
        updatedAt: now.toISOString()
      })
      this.audit.log({
        userId: user.id,
        action: 'auth.recovered_with_code',
        module: 'auth',
        entity: 'users',
        entityId: user.id
      })
    })
  }

  /** Verdadero si el usuario está inactivo y existe al menos otro Superadmin activo. */
  private recoveryBlockedForInactive(user: UserWithRole): boolean {
    return !user.isActive && this.ctx.repos.users.countActiveByRole(user.roleId) > 0
  }

  private inactiveRecoveryError(user: UserWithRole): AppError {
    this.audit.log({
      userId: user.id,
      action: 'auth.recovery_denied_inactive',
      module: 'auth',
      entity: 'users',
      entityId: user.id
    })
    return new AppError(
      'USER_INACTIVE',
      'El usuario está desactivado. Solicita a un Superadmin activo que lo reactive.'
    )
  }

  /**
   * Autorización en la misma pantalla (RF-002): valida credenciales de quien autoriza y que tenga
   * el permiso. No abre sesión; devuelve el id para registrarlo como `authorized_by`.
   */
  async verifyAuthorization(username: string, password: string, permission: PermissionKey): Promise<number> {
    const user = this.ctx.repos.users.findByUsername(username)
    if (!user || !user.isActive) {
      await this.fakeVerify(password)
      throw new AppError('INVALID_CREDENTIALS', 'Credenciales de autorización incorrectas')
    }
    const now = this.ctx.clock.now()
    if (this.isLocked(user, now)) throw this.lockedError(user, now)
    if (!(await this.ctx.hasher.verify(user.passwordHash, password))) {
      this.registerFailure(this.ctx.repos.users.findById(user.id)!, 'auth.authorization_failed')
      throw new AppError('INVALID_CREDENTIALS', 'Credenciales de autorización incorrectas')
    }
    const actor = this.access.actor(user.id)
    if (!actor.permissions.has(permission)) {
      throw new AppError('FORBIDDEN', 'El usuario que autoriza no tiene el permiso requerido')
    }
    return user.id
  }
}

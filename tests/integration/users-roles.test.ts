import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AppError } from '../../electron/services/errors'
import { auditActions, createTestApp, DEFAULT_PASSWORD, type TestApp } from '../helpers/test-app'

async function codeOf(fn: () => unknown): Promise<string> {
  try {
    await fn()
    return 'OK'
  } catch (e) {
    if (e instanceof AppError) return e.code
    if (e && typeof e === 'object' && 'issues' in e) return 'ZOD'
    throw e
  }
}

describe('usuarios: jerarquía de roles (RF-002)', () => {
  let app: TestApp
  let adminId: number
  let sellerId: number
  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    sellerId = await app.createUser('seller', 'vende1')
  })
  afterEach(() => app.close())

  it('el Administrador crea y administra vendedores', async () => {
    const created = await app.services.users.create(adminId, {
      username: 'vende2',
      fullName: 'Vendedora Dos',
      roleKey: 'seller',
      temporaryPassword: DEFAULT_PASSWORD
    })
    expect(created.mustChangePassword).toBe(true)
    expect(app.services.users.setActive(adminId, { userId: created.id, active: false }).isActive).toBe(false)
    expect((await app.services.users.resetPassword(adminId, { userId: sellerId, temporaryPassword: 'OtraTemp12' })).mustChangePassword).toBe(true)
  })

  it('el Administrador no puede crear ni tocar administradores ni Superadmin', async () => {
    const other = await app.createUser('admin', 'gerente2')
    expect(
      await codeOf(() =>
        app.services.users.create(adminId, { username: 'xx1', fullName: 'Otro admin', roleKey: 'admin', temporaryPassword: DEFAULT_PASSWORD })
      )
    ).toBe('FORBIDDEN')
    expect(await codeOf(() => app.services.users.setActive(adminId, { userId: other, active: false }))).toBe('FORBIDDEN')
    expect(await codeOf(() => app.services.users.resetPassword(adminId, { userId: app.superadminId, temporaryPassword: 'Hackeo1234' }))).toBe('FORBIDDEN')
    // Tampoco puede ascender a un vendedor.
    expect(await codeOf(() => app.services.users.update(adminId, { userId: sellerId, roleKey: 'admin' }))).toBe('FORBIDDEN')
  })

  it('el Vendedor no administra usuarios ni consulta la lista', async () => {
    expect(await codeOf(() => app.services.users.list(sellerId))).toBe('FORBIDDEN')
    expect(
      await codeOf(() =>
        app.services.users.create(sellerId, { username: 'xx2', fullName: 'Intruso', roleKey: 'seller', temporaryPassword: DEFAULT_PASSWORD })
      )
    ).toBe('FORBIDDEN')
  })

  it('nombre de usuario duplicado sin importar mayúsculas', async () => {
    expect(
      await codeOf(() =>
        app.services.users.create(app.superadminId, { username: 'VENDE1', fullName: 'Duplicado', roleKey: 'seller', temporaryPassword: DEFAULT_PASSWORD })
      )
    ).toBe('CONFLICT')
  })

  it('nadie se desactiva a sí mismo y siempre queda un Superadmin activo', async () => {
    expect(await codeOf(() => app.services.users.setActive(app.superadminId, { userId: app.superadminId, active: false }))).toBe('FORBIDDEN')
    const second = await app.createUser('superadmin', 'socio')
    app.services.users.setActive(app.superadminId, { userId: second, active: false })
    expect(await codeOf(() => app.services.users.update(second, { userId: app.superadminId, roleKey: 'admin' }))).toBe('UNAUTHENTICATED')
    expect(await codeOf(() => app.services.users.update(app.superadminId, { userId: app.superadminId, roleKey: 'admin' }))).toBe('FORBIDDEN')
  })

  it('el restablecimiento desbloquea y obliga a cambiar la contraseña', async () => {
    app.services.ctx.repos.users.update(sellerId, { lockedUntil: '2026-12-10T00:00:00.000Z', failedAttempts: 3 })
    await app.services.users.resetPassword(app.superadminId, { userId: sellerId, temporaryPassword: 'Temporal999' })
    const session = await app.services.auth.login({ username: 'vende1', password: 'Temporal999' })
    expect(session.mustChangePassword).toBe(true)
    expect(auditActions(app)).toContain('user.password_reset')
  })

  it('unlock limpia el bloqueo', () => {
    app.services.ctx.repos.users.update(sellerId, { lockedUntil: '2026-12-10T00:00:00.000Z', failedAttempts: 2 })
    const dto = app.services.users.unlock(adminId, sellerId)
    expect(dto.lockedUntil).toBeNull()
  })
})

describe('roles y permisos', () => {
  let app: TestApp
  let adminId: number
  let sellerId: number
  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    sellerId = await app.createUser('seller', 'vende1')
  })
  afterEach(() => app.close())

  it('el Superadmin concede cash.open al Vendedor y aplica de inmediato', () => {
    expect(app.services.access.actor(sellerId).permissions.has('cash.open')).toBe(false)
    const seller = app.services.users.listRoles(app.superadminId).find((r) => r.key === 'seller')!
    const role = app.services.users.setRolePermissions(app.superadminId, {
      roleKey: 'seller',
      permissionKeys: [...seller.permissions, 'cash.open']
    })
    expect(role.permissions).toContain('cash.open')
    expect(app.services.access.actor(sellerId).permissions.has('cash.open')).toBe(true)
    expect(auditActions(app)).toContain('role.permissions_changed')
  })

  it('los permisos del Superadmin no se modifican', async () => {
    expect(await codeOf(() => app.services.users.setRolePermissions(app.superadminId, { roleKey: 'superadmin', permissionKeys: [] }))).toBe('FORBIDDEN')
  })

  it('los permisos exclusivos del Superadmin no se asignan a otros roles', async () => {
    expect(
      await codeOf(() => app.services.users.setRolePermissions(app.superadminId, { roleKey: 'admin', permissionKeys: ['roles.manage'] }))
    ).toBe('VALIDATION')
  })

  it('el Administrador no puede cambiar permisos (ni escalar los suyos)', async () => {
    expect(
      await codeOf(() => app.services.users.setRolePermissions(adminId, { roleKey: 'admin', permissionKeys: ['audit.view'] }))
    ).toBe('FORBIDDEN')
  })

  it('claves de permiso desconocidas se rechazan en la validación', async () => {
    expect(
      await codeOf(() => app.services.users.setRolePermissions(app.superadminId, { roleKey: 'seller', permissionKeys: ['todo.poder'] }))
    ).toBe('ZOD')
  })

  it('quitar un permiso corta el acceso a esa acción en el siguiente llamado', async () => {
    app.services.users.setRolePermissions(app.superadminId, { roleKey: 'admin', permissionKeys: ['products.view'] })
    expect(await codeOf(() => app.services.users.list(adminId))).toBe('FORBIDDEN')
  })
})

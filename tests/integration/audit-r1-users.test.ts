import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AppError } from '../../electron/services/errors'
import { auditActions, createTestApp, SUPERADMIN, type TestApp } from '../helpers/test-app'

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

const userRow = (app: TestApp, id: number) =>
  app.handle.sqlite.prepare('SELECT is_active, recovery_code_hash, role_id FROM users WHERE id = ?').get(id) as {
    is_active: number
    recovery_code_hash: string | null
    role_id: number
  }

/** Código conocido que se instala con el mismo hasher de producción (el asistente no lo expone a la prueba). */
const KNOWN_CODE = 'ABCDE-FGHJK-LMNPQ-RSTUV'

/** Instala KNOWN_CODE y lo rota con una recuperación legítima (cuenta activa): devuelve el código vigente. */
async function ownerRecoveryCode(app: TestApp): Promise<string> {
  const hash = await app.services.ctx.hasher.hash(KNOWN_CODE.replaceAll('-', ''))
  app.handle.sqlite.prepare('UPDATE users SET recovery_code_hash = ? WHERE id = ?').run(hash, app.superadminId)
  const r = await app.services.auth.recoverSuperadmin({ username: SUPERADMIN.username, recoveryCode: KNOWN_CODE, newPassword: 'Recuperada1' })
  return r.recoveryCode
}

describe('SEC-002: un Superadmin desactivado no recupera acceso con su código', () => {
  let app: TestApp
  let ownerCode: string
  let backupId: number

  beforeEach(async () => {
    app = await createTestApp()
    backupId = await app.createUser('superadmin', 'socio')
    ownerCode = await ownerRecoveryCode(app)
    expect(userRow(app, app.superadminId)).toMatchObject({ is_active: 1 })
  })
  afterEach(() => app.close())

  it('al desactivarlo se invalida su código y no puede reactivarse con él', async () => {
    expect(app.services.users.setActive(backupId, { userId: app.superadminId, active: false }).isActive).toBe(false)
    expect(userRow(app, app.superadminId).recovery_code_hash).toBeNull()

    const code = await codeOf(() =>
      app.services.auth.recoverSuperadmin({ username: SUPERADMIN.username, recoveryCode: ownerCode, newPassword: 'MeReactivo1' })
    )
    expect(code).not.toBe('OK')
    expect(userRow(app, app.superadminId).is_active).toBe(0)
    expect(await codeOf(() => app.services.auth.login({ username: SUPERADMIN.username, password: 'MeReactivo1' }))).not.toBe('OK')
  })

  it('defensa en profundidad: aun con un código previo en la base, se rechaza si hay otro Superadmin activo', async () => {
    // Estado heredado de versiones anteriores: inactivo pero con código todavía guardado.
    app.handle.sqlite.prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(app.superadminId)
    const before = userRow(app, app.superadminId).recovery_code_hash
    expect(before).not.toBeNull()

    expect(
      await codeOf(() =>
        app.services.auth.recoverSuperadmin({ username: SUPERADMIN.username, recoveryCode: ownerCode, newPassword: 'MeReactivo1' })
      )
    ).toBe('USER_INACTIVE')
    const after = userRow(app, app.superadminId)
    expect(after.is_active).toBe(0)
    // El código no se consume ni se rota, y la contraseña no cambia.
    expect(after.recovery_code_hash).toBe(before)
    expect(await codeOf(() => app.services.auth.login({ username: SUPERADMIN.username, password: 'MeReactivo1' }))).toBe('INVALID_CREDENTIALS')
    expect(auditActions(app)).toContain('auth.recovery_denied_inactive')
  })

  it('emergencia real: si no queda ningún Superadmin activo, el código sí reactiva la cuenta', async () => {
    app.handle.sqlite.prepare('UPDATE users SET is_active = 0 WHERE id IN (?, ?)').run(app.superadminId, backupId)
    const r = await app.services.auth.recoverSuperadmin({ username: SUPERADMIN.username, recoveryCode: ownerCode, newPassword: 'Emergencia1' })
    expect(r.recoveryCode).not.toBe(ownerCode)
    expect(userRow(app, app.superadminId).is_active).toBe(1)
    expect((await app.services.auth.login({ username: SUPERADMIN.username, password: 'Emergencia1' })).roleKey).toBe('superadmin')
  })

  it('quitarle el rol Superadmin también invalida su código', async () => {
    const dto = app.services.users.update(backupId, { userId: app.superadminId, roleKey: 'admin' })
    expect(dto.roleKey).toBe('admin')
    expect(userRow(app, app.superadminId).recovery_code_hash).toBeNull()
    expect(
      await codeOf(() =>
        app.services.auth.recoverSuperadmin({ username: SUPERADMIN.username, recoveryCode: ownerCode, newPassword: 'MeAsciendo1' })
      )
    ).toBe('INVALID_CREDENTIALS')
  })

  it('carrera: si lo desactivan entre verificar el código y guardar, se rechaza y la auditoría persiste', async () => {
    const original = app.handle.transaction.bind(app.handle)
    let raced = false
    app.handle.transaction = <T>(fn: () => T): T => {
      if (!raced) {
        raced = true
        // Desactivación concurrente que no pasó por UserService (p. ej. datos heredados).
        app.handle.sqlite.prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(app.superadminId)
      }
      return original(fn)
    }
    expect(
      await codeOf(() =>
        app.services.auth.recoverSuperadmin({ username: SUPERADMIN.username, recoveryCode: ownerCode, newPassword: 'MeReactivo1' })
      )
    ).toBe('USER_INACTIVE')
    app.handle.transaction = original
    expect(userRow(app, app.superadminId).is_active).toBe(0)
    expect(auditActions(app)).toContain('auth.recovery_denied_inactive')
  })

  it('reactivar por un Superadmin no restaura un código de recuperación', () => {
    app.services.users.setActive(backupId, { userId: app.superadminId, active: false })
    expect(app.services.users.setActive(backupId, { userId: app.superadminId, active: true }).isActive).toBe(true)
    expect(userRow(app, app.superadminId).recovery_code_hash).toBeNull()
  })
})

describe('UserService.update() y regla del último Superadmin (TEST-002, BE-005)', () => {
  let app: TestApp
  let adminId: number
  let sellerId: number
  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    sellerId = await app.createUser('seller', 'vende1')
  })
  afterEach(() => app.close())

  it('actualiza el nombre y audita valores anterior y nuevo', () => {
    const dto = app.services.users.update(adminId, { userId: sellerId, fullName: 'Vendedora Renombrada' })
    expect(dto.fullName).toBe('Vendedora Renombrada')
    expect(dto.roleKey).toBe('seller')
    const log = app.handle.sqlite
      .prepare("SELECT old_data, new_data FROM audit_logs WHERE action = 'user.updated' ORDER BY id DESC LIMIT 1")
      .get() as { old_data: string; new_data: string }
    expect(JSON.parse(log.old_data)).toMatchObject({ fullName: 'Usuario seller 2', role: 'seller' })
    expect(JSON.parse(log.new_data)).toMatchObject({ fullName: 'Vendedora Renombrada', role: 'seller' })
  })

  it('el Superadmin cambia roles; nadie cambia su propio rol; usuario inexistente es NOT_FOUND', async () => {
    expect(app.services.users.update(app.superadminId, { userId: sellerId, roleKey: 'admin' }).roleKey).toBe('admin')
    expect(await codeOf(() => app.services.users.update(app.superadminId, { userId: app.superadminId, roleKey: 'admin' }))).toBe('FORBIDDEN')
    // Un Administrador no administra cuentas Administrador, tampoco la suya (regla existente).
    expect(await codeOf(() => app.services.users.update(adminId, { userId: adminId, fullName: 'Yo mismo' }))).toBe('FORBIDDEN')
    expect(await codeOf(() => app.services.users.update(app.superadminId, { userId: 99999, fullName: 'Nadie' }))).toBe('NOT_FOUND')
    expect(await codeOf(() => app.services.users.update(sellerId, { userId: adminId, fullName: 'Nombre Valido' }))).toBe('FORBIDDEN')
  })

  it('no permite dejar el sistema sin Superadmin activo aunque la carrera ocurra entre validar y guardar (setActive)', async () => {
    const backupId = await app.createUser('superadmin', 'socio')
    // Simula que, justo antes de la transacción, otro proceso desactiva al Superadmin que actúa.
    const original = app.handle.transaction.bind(app.handle)
    let raced = false
    app.handle.transaction = <T>(fn: () => T): T => {
      if (!raced) {
        raced = true
        app.handle.sqlite.prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(backupId)
      }
      return original(fn)
    }
    expect(await codeOf(() => app.services.users.setActive(backupId, { userId: app.superadminId, active: false }))).toBe('CONFLICT')
    app.handle.transaction = original
    expect(userRow(app, app.superadminId).is_active).toBe(1)
  })

  it('la misma regla aplica al cambiar de rol dentro de la transacción (update)', async () => {
    const backupId = await app.createUser('superadmin', 'socio')
    const original = app.handle.transaction.bind(app.handle)
    let raced = false
    app.handle.transaction = <T>(fn: () => T): T => {
      if (!raced) {
        raced = true
        app.handle.sqlite.prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(backupId)
      }
      return original(fn)
    }
    expect(await codeOf(() => app.services.users.update(backupId, { userId: app.superadminId, roleKey: 'admin' }))).toBe('CONFLICT')
    app.handle.transaction = original
    const row = userRow(app, app.superadminId)
    expect(row.recovery_code_hash).not.toBeNull()
    expect(app.services.ctx.repos.users.findById(app.superadminId)!.roleKey).toBe('superadmin')
  })

  it('con dos Superadmin activos sí se puede desactivar o degradar a uno', async () => {
    const backupId = await app.createUser('superadmin', 'socio')
    expect(app.services.users.update(app.superadminId, { userId: backupId, roleKey: 'admin' }).roleKey).toBe('admin')
    expect(app.services.users.setActive(app.superadminId, { userId: backupId, active: false }).isActive).toBe(false)
    // Repetir el mismo estado no genera auditoría nueva.
    const n = auditActions(app).length
    expect(app.services.users.setActive(app.superadminId, { userId: backupId, active: false }).isActive).toBe(false)
    expect(auditActions(app).length).toBe(n)
    expect(await codeOf(() => app.services.users.setActive(app.superadminId, { userId: app.superadminId, active: false }))).toBe('FORBIDDEN')
  })
})

describe('FE-006: SessionInfo incluye la zona horaria del negocio', () => {
  let app: TestApp
  beforeEach(async () => {
    app = await createTestApp()
  })
  afterEach(() => app.close())

  it('expone app.timezone y refleja los cambios de configuración', async () => {
    const s = await app.services.auth.login({ username: SUPERADMIN.username, password: SUPERADMIN.password })
    expect(s.timezone).toBe('America/Mexico_City')
    app.services.settings.update(app.superadminId, { 'app.timezone': 'America/Tijuana' })
    expect(app.services.auth.sessionInfo(app.superadminId).timezone).toBe('America/Tijuana')
  })
})

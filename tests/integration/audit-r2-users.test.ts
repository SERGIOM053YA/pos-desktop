import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppError } from '../../electron/services/errors'
import { auditActions, createTestApp, type TestApp } from '../helpers/test-app'

/**
 * N3 (BE-005): UserService.update y setActive leen el usuario antes de la transacción (para validar
 * permisos) y lo vuelven a leer dentro de ella. Estas pruebas meten una escritura concurrente
 * justo en esa ventana —entre la lectura externa y el BEGIN IMMEDIATE—, como haría otra terminal o
 * una segunda sesión. Si la regla se evaluara con la lectura externa (dato viejo), fallarían.
 */

/** Ejecuta `concurrent` inmediatamente antes de la próxima transacción del servicio. */
function raceBeforeNextTransaction(app: TestApp, concurrent: () => void): void {
  const original = app.handle.transaction.bind(app.handle)
  vi.spyOn(app.handle, 'transaction').mockImplementationOnce(<T>(fn: () => T): T => {
    concurrent()
    return original(fn)
  })
}

const roleId = (app: TestApp, key: string) =>
  (app.handle.sqlite.prepare('SELECT id FROM roles WHERE key = ?').get(key) as { id: number }).id

const sql = (app: TestApp, statement: string, ...params: unknown[]) => app.handle.sqlite.prepare(statement).run(...params)

const lastAudit = (app: TestApp) =>
  app.handle.sqlite.prepare('SELECT action, old_data, new_data FROM audit_logs ORDER BY id DESC LIMIT 1').get() as {
    action: string
    old_data: string | null
    new_data: string | null
  }

async function codeOf(fn: () => unknown): Promise<string> {
  try {
    await fn()
    return 'OK'
  } catch (e) {
    if (e instanceof AppError) return e.code
    throw e
  }
}

describe('N3: UserService decide con el estado leído dentro de la transacción', () => {
  let app: TestApp
  let partnerId: number

  beforeEach(async () => {
    app = await createTestApp()
    partnerId = await app.createUser('superadmin', 'socio')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    app.close()
  })

  it('setActive: si otra sesión degradó al usuario a Administrador, desactivarlo ya no choca con «último Superadmin»', async () => {
    // Lectura externa: «socio» es Superadmin activo. En la ventana, otra sesión lo pasa a Administrador
    // y desactiva al dueño: con el dato viejo se rechazaría por ser «el último Superadmin».
    raceBeforeNextTransaction(app, () => {
      sql(app, 'UPDATE users SET role_id = ? WHERE id = ?', roleId(app, 'admin'), partnerId)
    })
    expect(app.services.users.setActive(app.superadminId, { userId: partnerId, active: false }).isActive).toBe(false)
  })

  it('setActive: si otra sesión ya lo desactivó, no se repite el cambio ni la bitácora', () => {
    const before = auditActions(app).length
    raceBeforeNextTransaction(app, () => {
      sql(app, 'UPDATE users SET is_active = 0 WHERE id = ?', partnerId)
    })
    expect(app.services.users.setActive(app.superadminId, { userId: partnerId, active: false }).isActive).toBe(false)
    expect(auditActions(app)).toHaveLength(before)
  })

  it('setActive: si en la ventana otro Superadmin quedó inactivo, se protege al último activo', async () => {
    raceBeforeNextTransaction(app, () => {
      sql(app, 'UPDATE users SET is_active = 0 WHERE id = ?', app.superadminId)
    })
    expect(await codeOf(() => app.services.users.setActive(app.superadminId, { userId: partnerId, active: false }))).toBe('CONFLICT')
    expect((app.handle.sqlite.prepare('SELECT is_active FROM users WHERE id = ?').get(partnerId) as { is_active: number }).is_active).toBe(1)
  })

  it('update: si otra sesión desactivó al usuario, cambiarle el rol ya no choca con «último Superadmin»', () => {
    raceBeforeNextTransaction(app, () => {
      sql(app, 'UPDATE users SET is_active = 0 WHERE id = ?', partnerId)
    })
    expect(app.services.users.update(app.superadminId, { userId: partnerId, roleKey: 'admin' }).roleKey).toBe('admin')
  })

  it('setActive: si otra sesión lo desactivó y aquí se reactiva, la bitácora registra el estado vigente', () => {
    raceBeforeNextTransaction(app, () => {
      sql(app, 'UPDATE users SET is_active = 0 WHERE id = ?', partnerId)
    })
    expect(app.services.users.setActive(app.superadminId, { userId: partnerId, active: true }).isActive).toBe(true)
    const audit = lastAudit(app)
    expect(audit.action).toBe('user.activated')
    expect(JSON.parse(audit.old_data!)).toEqual({ isActive: false })
  })

  it('update: la bitácora registra como rol anterior el vigente, no el leído antes', () => {
    raceBeforeNextTransaction(app, () => {
      sql(app, 'UPDATE users SET role_id = ? WHERE id = ?', roleId(app, 'admin'), partnerId)
    })
    expect(app.services.users.update(app.superadminId, { userId: partnerId, roleKey: 'seller' }).roleKey).toBe('seller')
    expect(JSON.parse(lastAudit(app).old_data!)).toMatchObject({ role: 'admin' })
  })

  it('update: si otra sesión cambió el rol y aquí solo se cambia el nombre, la bitácora conserva el rol vigente', () => {
    raceBeforeNextTransaction(app, () => {
      sql(app, 'UPDATE users SET role_id = ? WHERE id = ?', roleId(app, 'admin'), partnerId)
    })
    app.services.users.update(app.superadminId, { userId: partnerId, fullName: 'Socio Renombrado' })
    expect(JSON.parse(lastAudit(app).new_data!)).toEqual({ fullName: 'Socio Renombrado', role: 'admin' })
  })

  it('update: si otra sesión cambió el nombre y aquí solo se cambia el rol, la bitácora conserva el nombre vigente', () => {
    raceBeforeNextTransaction(app, () => {
      sql(app, "UPDATE users SET full_name = 'Nombre de otra sesión' WHERE id = ?", partnerId)
    })
    app.services.users.update(app.superadminId, { userId: partnerId, roleKey: 'admin' })
    expect(JSON.parse(lastAudit(app).new_data!)).toEqual({ fullName: 'Nombre de otra sesión', role: 'admin' })
  })

  it('update: si otra sesión ya cambió el rol, pedir el rol que tenía al leerlo sí lo aplica y lo audita bien', async () => {
    const adminId = await app.createUser('admin', 'gerente')
    raceBeforeNextTransaction(app, () => {
      sql(app, 'UPDATE users SET role_id = ? WHERE id = ?', roleId(app, 'seller'), adminId)
    })
    expect(app.services.users.update(app.superadminId, { userId: adminId, roleKey: 'admin' }).roleKey).toBe('admin')
    const audit = lastAudit(app)
    expect(JSON.parse(audit.old_data!)).toMatchObject({ role: 'seller' })
    expect(JSON.parse(audit.new_data!)).toMatchObject({ role: 'admin' })
  })

  it('update: si otra sesión lo promovió a Superadmin en la ventana, un administrador sin permiso ya no puede tocarlo', async () => {
    const gerenteId = await app.createUser('admin', 'gerente2')
    const vendedorId = await app.createUser('seller', 'vende9')
    raceBeforeNextTransaction(app, () => {
      sql(app, 'UPDATE users SET role_id = ? WHERE id = ?', roleId(app, 'superadmin'), vendedorId)
    })
    expect(await codeOf(() => app.services.users.update(gerenteId, { userId: vendedorId, fullName: 'Cambio indebido' }))).toBe('FORBIDDEN')
  })

  it('update: la bitácora registra como dato anterior el nombre vigente, no el leído antes', () => {
    raceBeforeNextTransaction(app, () => {
      sql(app, "UPDATE users SET full_name = 'Nombre cambiado por otra sesión' WHERE id = ?", partnerId)
    })
    app.services.users.update(app.superadminId, { userId: partnerId, fullName: 'Socio Renombrado' })
    const audit = lastAudit(app)
    expect(audit.action).toBe('user.updated')
    expect(JSON.parse(audit.old_data!)).toMatchObject({ fullName: 'Nombre cambiado por otra sesión' })
  })

  it('update: si otra sesión lo promovió a Superadmin, al degradarlo se borra su código de recuperación', async () => {
    const adminId = await app.createUser('admin', 'gerente')
    raceBeforeNextTransaction(app, () => {
      sql(app, "UPDATE users SET role_id = ?, recovery_code_hash = 'hash-vigente' WHERE id = ?", roleId(app, 'superadmin'), adminId)
    })
    expect(app.services.users.update(app.superadminId, { userId: adminId, roleKey: 'seller' }).roleKey).toBe('seller')
    expect((app.handle.sqlite.prepare('SELECT recovery_code_hash FROM users WHERE id = ?').get(adminId) as { recovery_code_hash: string | null }).recovery_code_hash).toBeNull()
  })
})

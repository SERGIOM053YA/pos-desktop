import { afterEach, describe, expect, it, vi } from 'vitest'
import { ZodError } from 'zod'
import { argon2id } from 'hash-wasm'
import { AppError } from '../../electron/services/errors'
import { auditActions, createTestApp, createTestDb, DEFAULT_PASSWORD, SUPERADMIN, type TestApp } from '../helpers/test-app'

async function expectCode(promise: Promise<unknown> | (() => unknown), code: string) {
  try {
    await (typeof promise === 'function' ? promise() : promise)
    expect.unreachable(`Se esperaba ${code}`)
  } catch (e) {
    expect(e).toBeInstanceOf(AppError)
    expect((e as AppError).code).toBe(code)
  }
}

describe('asistente inicial (RF-001, CA-002)', () => {
  it('crea el primer Superadmin con hash scrypt y un código de recuperación de un solo uso', async () => {
    const { handle, services } = createTestDb()
    expect(services.auth.isSetupRequired()).toBe(true)
    const result = await services.auth.createInitialSuperadmin(SUPERADMIN)
    expect(result.recoveryCode).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}$/)
    const row = handle.sqlite.prepare('SELECT * FROM users').get() as Record<string, unknown>
    expect(row.password_hash).toMatch(/^scrypt\$v1\$1024\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/)
    expect(row.recovery_code_hash).toMatch(/^scrypt\$v1\$1024\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/)
    expect(JSON.stringify(row)).not.toContain(SUPERADMIN.password)
    expect(JSON.stringify(row)).not.toContain(result.recoveryCode)
    expect(services.auth.isSetupRequired()).toBe(false)
    // La auditoría registra la creación sin contraseñas ni códigos.
    const audit = handle.sqlite.prepare('SELECT * FROM audit_logs').all()
    expect(JSON.stringify(audit)).not.toContain(SUPERADMIN.password)
    expect(JSON.stringify(audit)).not.toContain(result.recoveryCode.replaceAll('-', ''))
    handle.close()
  })

  it('no se puede ejecutar dos veces', async () => {
    const { handle, services } = createTestDb()
    await services.auth.createInitialSuperadmin(SUPERADMIN)
    await expectCode(services.auth.createInitialSuperadmin({ ...SUPERADMIN, username: 'otro' }), 'SETUP_ALREADY_DONE')
    handle.close()
  })

  it('dos asistentes simultáneos solo crean un Superadmin', async () => {
    const { handle, services } = createTestDb()
    const results = await Promise.allSettled([
      services.auth.createInitialSuperadmin(SUPERADMIN),
      services.auth.createInitialSuperadmin({ ...SUPERADMIN, username: 'otro' })
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(services.ctx.repos.users.count()).toBe(1)
    handle.close()
  })

  it('rechaza contraseñas débiles', async () => {
    const { handle, services } = createTestDb()
    await expect(services.auth.createInitialSuperadmin({ ...SUPERADMIN, password: 'corta1' })).rejects.toBeInstanceOf(ZodError)
    await expect(services.auth.createInitialSuperadmin({ ...SUPERADMIN, password: 'sinnumeros' })).rejects.toBeInstanceOf(ZodError)
    expect(services.auth.isSetupRequired()).toBe(true)
    handle.close()
  })
})

describe('inicio de sesión', () => {
  let app: TestApp
  afterEach(() => app.close())

  it('entra con usuario sin distinguir mayúsculas y registra último acceso', async () => {
    app = await createTestApp()
    const session = await app.services.auth.login({ username: 'DUENO', password: SUPERADMIN.password })
    expect(session.roleKey).toBe('superadmin')
    expect(session.permissions).toContain('roles.manage')
    expect(session.idleTimeoutMinutes).toBe(30)
    expect(app.services.ctx.repos.users.findById(session.userId)!.lastLoginAt).toBe('2026-12-09T18:00:00.000Z')
    expect(auditActions(app)).toContain('auth.login')
  })

  it('CONF-004: un hash Argon2id heredado sigue entrando y se migra a scrypt en el login', async () => {
    app = await createTestApp()
    const legacy = await argon2id({
      password: SUPERADMIN.password,
      salt: new Uint8Array(16).fill(3),
      parallelism: 1,
      iterations: 2,
      memorySize: 1024,
      hashLength: 32,
      outputType: 'encoded'
    })
    app.handle.sqlite.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(legacy, app.superadminId)
    // Contraseña incorrecta: no toca el hash heredado.
    await expectCode(app.services.auth.login({ username: 'dueno', password: 'Incorrecta1' }), 'INVALID_CREDENTIALS')
    expect(app.services.ctx.repos.users.findById(app.superadminId)!.passwordHash).toBe(legacy)
    await app.services.auth.login({ username: 'dueno', password: SUPERADMIN.password })
    const migrated = app.services.ctx.repos.users.findById(app.superadminId)!.passwordHash
    expect(migrated).toMatch(/^scrypt\$v1\$1024\$8\$1\$/)
    expect(app.services.ctx.hasher.needsRehash(migrated)).toBe(false)
    // Un segundo login ya no regenera el hash.
    await app.services.auth.login({ username: 'dueno', password: SUPERADMIN.password })
    expect(app.services.ctx.repos.users.findById(app.superadminId)!.passwordHash).toBe(migrated)
  })

  describe('CONF-004: el rehash no pisa un cambio de contraseña simultáneo', () => {
    const legacyHash = () =>
      argon2id({ password: SUPERADMIN.password, salt: new Uint8Array(16).fill(5), parallelism: 1, iterations: 2, memorySize: 1024, hashLength: 32, outputType: 'encoded' })
    const setHash = (h: string) => app.handle.sqlite.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(h, app.superadminId)
    const storedHash = () => app.services.ctx.repos.users.findById(app.superadminId)!.passwordHash

    it('si el hash cambia mientras se verifica, no se regenera', async () => {
      app = await createTestApp()
      setHash(await legacyHash())
      const hasher = app.services.ctx.hasher
      const original = hasher.verify.bind(hasher)
      const spy = vi.spyOn(hasher, 'verify').mockImplementation(async (h, plain) => {
        const ok = await original(h, plain)
        setHash('cambiada-en-paralelo')
        return ok
      })
      await app.services.auth.login({ username: 'dueno', password: SUPERADMIN.password })
      spy.mockRestore()
      expect(storedHash()).toBe('cambiada-en-paralelo')
    })

    it('si el hash cambia mientras se calcula el nuevo, no se sobrescribe', async () => {
      app = await createTestApp()
      setHash(await legacyHash())
      const hasher = app.services.ctx.hasher
      const original = hasher.hash.bind(hasher)
      const spy = vi.spyOn(hasher, 'hash').mockImplementation(async (plain) => {
        const h = await original(plain)
        setHash('cambiada-en-paralelo')
        return h
      })
      await app.services.auth.login({ username: 'dueno', password: SUPERADMIN.password })
      spy.mockRestore()
      expect(storedHash()).toBe('cambiada-en-paralelo')
    })
  })

  it('usuario inexistente y contraseña incorrecta dan el mismo error', async () => {
    app = await createTestApp()
    await expectCode(app.services.auth.login({ username: 'nadie', password: 'x' }), 'INVALID_CREDENTIALS')
    await expectCode(app.services.auth.login({ username: 'dueno', password: 'Incorrecta1' }), 'INVALID_CREDENTIALS')
  })

  it('bloquea 15 minutos tras 5 intentos fallidos, incluso con la contraseña correcta', async () => {
    app = await createTestApp()
    for (let i = 0; i < 4; i++) {
      await expectCode(app.services.auth.login({ username: 'dueno', password: 'Mala12345' }), 'INVALID_CREDENTIALS')
    }
    expect(app.services.ctx.repos.users.findByUsername('dueno')!.failedAttempts).toBe(4)
    await expectCode(app.services.auth.login({ username: 'dueno', password: 'Mala12345' }), 'INVALID_CREDENTIALS')
    expect(app.services.ctx.repos.users.findByUsername('dueno')!.lockedUntil).toBe('2026-12-09T18:15:00.000Z')
    await expectCode(app.services.auth.login({ username: 'dueno', password: SUPERADMIN.password }), 'ACCOUNT_LOCKED')
    expect(auditActions(app)).toContain('auth.locked')

    app.clock.advanceMinutes(14)
    await expectCode(app.services.auth.login({ username: 'dueno', password: SUPERADMIN.password }), 'ACCOUNT_LOCKED')
    app.clock.advanceMinutes(2)
    const session = await app.services.auth.login({ username: 'dueno', password: SUPERADMIN.password })
    expect(session.username).toBe('dueno')
    const user = app.services.ctx.repos.users.findByUsername('dueno')!
    expect(user.failedAttempts).toBe(0)
    expect(user.lockedUntil).toBeNull()
  })

  it('respeta los intentos configurados', async () => {
    app = await createTestApp()
    app.services.settings.update(app.superadminId, { 'auth.max_failed_attempts': 3, 'auth.lock_minutes': 60 })
    for (let i = 0; i < 3; i++) {
      await expectCode(app.services.auth.login({ username: 'dueno', password: 'Mala12345' }), 'INVALID_CREDENTIALS')
    }
    expect(app.services.ctx.repos.users.findByUsername('dueno')!.lockedUntil).toBe('2026-12-09T19:00:00.000Z')
  })

  it('un usuario desactivado no puede entrar', async () => {
    app = await createTestApp()
    const id = await app.createUser('seller', 'vende1')
    app.services.users.setActive(app.superadminId, { userId: id, active: false })
    await expectCode(app.services.auth.login({ username: 'vende1', password: DEFAULT_PASSWORD }), 'USER_INACTIVE')
    // Y si ya tenía sesión, el siguiente acceso al Main Process la rechaza.
    await expectCode(() => app.services.access.actor(id), 'UNAUTHENTICATED')
  })

  it('un usuario creado por un administrador debe cambiar su contraseña al entrar', async () => {
    app = await createTestApp()
    const id = await app.createUser('seller', 'vende1')
    const session = await app.services.auth.login({ username: 'vende1', password: DEFAULT_PASSWORD })
    expect(session.mustChangePassword).toBe(true)
    await expect(
      app.services.auth.changePassword(id, { currentPassword: 'Equivocada1', newPassword: 'NuevaClave9' })
    ).rejects.toMatchObject({ code: 'VALIDATION' })
    await expect(
      app.services.auth.changePassword(id, { currentPassword: DEFAULT_PASSWORD, newPassword: DEFAULT_PASSWORD })
    ).rejects.toMatchObject({ code: 'VALIDATION' })
    const after = await app.services.auth.changePassword(id, { currentPassword: DEFAULT_PASSWORD, newPassword: 'NuevaClave9' })
    expect(after.mustChangePassword).toBe(false)
    await expectCode(app.services.auth.login({ username: 'vende1', password: DEFAULT_PASSWORD }), 'INVALID_CREDENTIALS')
    expect((await app.services.auth.login({ username: 'vende1', password: 'NuevaClave9' })).userId).toBe(id)
  })
})

describe('recuperación del Superadmin con código', () => {
  it('el código sirve una sola vez y entrega uno nuevo', async () => {
    const { handle, services } = createTestDb()
    const { recoveryCode } = await services.auth.createInitialSuperadmin(SUPERADMIN)
    const typed = recoveryCode.toLowerCase().replaceAll('-', ' ')
    const result = await services.auth.recoverSuperadmin({ username: 'dueno', recoveryCode: typed, newPassword: 'Recuperada7' })
    expect(result.recoveryCode).not.toBe(recoveryCode)
    expect((await services.auth.login({ username: 'dueno', password: 'Recuperada7' })).roleKey).toBe('superadmin')
    await expectCode(
      services.auth.recoverSuperadmin({ username: 'dueno', recoveryCode, newPassword: 'OtraClave77' }),
      'INVALID_CREDENTIALS'
    )
    const again = await services.auth.recoverSuperadmin({
      username: 'dueno',
      recoveryCode: result.recoveryCode,
      newPassword: 'OtraClave77'
    })
    expect(again.recoveryCode).toHaveLength(23)
    handle.close()
  })

  it('mientras el usuario esté bloqueado no acepta códigos, y no sirve para otros roles', async () => {
    const app = await createTestApp()
    app.services.ctx.repos.users.update(app.superadminId, { lockedUntil: '2026-12-09T23:00:00.000Z' })
    await expectCode(
      app.services.auth.recoverSuperadmin({ username: 'dueno', recoveryCode: 'AAAAA-BBBBB-CCCCC-DDDDD', newPassword: 'Nueva1234' }),
      'ACCOUNT_LOCKED'
    )
    await app.createUser('admin', 'gerente')
    await expectCode(
      app.services.auth.recoverSuperadmin({ username: 'gerente', recoveryCode: 'AAAAA-BBBBB-CCCCC-DDDDD', newPassword: 'Nueva1234' }),
      'INVALID_CREDENTIALS'
    )
    app.close()
  })

  it('los códigos equivocados cuentan para el bloqueo', async () => {
    const app = await createTestApp()
    for (let i = 0; i < 5; i++) {
      await expectCode(
        app.services.auth.recoverSuperadmin({ username: 'dueno', recoveryCode: 'AAAAA-BBBBB-CCCCC-DDDDD', newPassword: 'Nueva1234' }),
        'INVALID_CREDENTIALS'
      )
    }
    expect(app.services.ctx.repos.users.findById(app.superadminId)!.lockedUntil).not.toBeNull()
    app.close()
  })
})

describe('autorización en la misma pantalla', () => {
  it('acepta credenciales de quien tiene el permiso y rechaza a quien no', async () => {
    const app = await createTestApp()
    await app.createUser('admin', 'gerente')
    await app.createUser('seller', 'vende1')
    expect(await app.services.auth.verifyAuthorization('gerente', DEFAULT_PASSWORD, 'sales.cancel')).toBeGreaterThan(0)
    await expectCode(app.services.auth.verifyAuthorization('vende1', DEFAULT_PASSWORD, 'sales.cancel'), 'FORBIDDEN')
    await expectCode(app.services.auth.verifyAuthorization('gerente', 'Mala12345', 'sales.cancel'), 'INVALID_CREDENTIALS')
    app.close()
  })
})

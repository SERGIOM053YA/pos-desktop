import { describe, expect, it } from 'vitest'
import { ALL_PERMISSION_KEYS, DEFAULT_ROLE_PERMISSIONS, SUPERADMIN_ONLY } from '@shared/permissions'
import { DEFAULT_SETTINGS, SETTING_KEYS, settingsSchemas } from '@shared/settings'

describe('permisos por defecto (RF-002)', () => {
  it('las claves son únicas', () => {
    expect(new Set(ALL_PERMISSION_KEYS).size).toBe(ALL_PERMISSION_KEYS.length)
  })

  it('el Superadmin tiene todos', () => {
    expect([...DEFAULT_ROLE_PERMISSIONS.superadmin].sort()).toEqual([...ALL_PERMISSION_KEYS].sort())
  })

  it('ningún otro rol trae permisos exclusivos del Superadmin', () => {
    for (const role of ['admin', 'seller'] as const) {
      expect(DEFAULT_ROLE_PERMISSIONS[role].filter((k) => SUPERADMIN_ONLY.has(k))).toEqual([])
    }
  })

  it('Administrador: no ve auditoría ni restaura; sí respalda y administra vendedores', () => {
    const admin = DEFAULT_ROLE_PERMISSIONS.admin
    expect(admin).not.toContain('audit.view')
    expect(admin).not.toContain('backups.restore')
    expect(admin).not.toContain('settings.manage')
    expect(admin).toContain('backups.create')
    expect(admin).toContain('users.manage')
    expect(admin).not.toContain('users.manage_admins')
  })

  it('Vendedor: solo consulta productos, vende y ve sus reportes', () => {
    expect([...DEFAULT_ROLE_PERMISSIONS.seller].sort()).toEqual(['products.view', 'reports.own', 'sales.create'])
  })
})

describe('configuración por defecto (RF-016)', () => {
  it('cada valor por defecto cumple su esquema', () => {
    for (const key of SETTING_KEYS) expect(settingsSchemas[key].safeParse(DEFAULT_SETTINGS[key]).success).toBe(true)
  })

  it('valores acordados: caducidad 7 días, 5 intentos, 15 min de bloqueo, 30 min de inactividad', () => {
    expect(DEFAULT_SETTINGS['inventory.expiry_alert_days']).toBe(7)
    expect(DEFAULT_SETTINGS['auth.max_failed_attempts']).toBe(5)
    expect(DEFAULT_SETTINGS['auth.lock_minutes']).toBe(15)
    expect(DEFAULT_SETTINGS['auth.idle_timeout_minutes']).toBe(30)
    expect(DEFAULT_SETTINGS['backups.retention']).toBe(30)
  })
})

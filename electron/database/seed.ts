import { DEFAULT_ROLE_PERMISSIONS, PERMISSIONS, ROLE_NAMES, type RoleKey } from '@shared/permissions'
import { DEFAULT_SETTINGS, SETTING_KEYS } from '@shared/settings'
import type { DatabaseHandle } from './connection'

/** Unidades de RF-008: unidad comercial, unidad base y factor. */
export const SEED_UNITS = [
  { code: 'pza', name: 'Pieza', baseUnit: 'piece', factor: 1 },
  { code: 'kg', name: 'Kilogramo', baseUnit: 'g', factor: 1000 },
  { code: 'l', name: 'Litro', baseUnit: 'ml', factor: 1000 }
] as const

/** Secuencias de folios: venta, entrada, código interno de producto y EAN-13 interno. */
export const SEED_SEQUENCES = ['sale', 'receipt', 'product', 'internal_barcode'] as const

/**
 * Semilla solo técnica (RN-003): roles, permisos, unidades, configuración y secuencias.
 * Nunca siembra usuarios, productos, precios ni inventario. Es idempotente: se puede ejecutar
 * en cada arranque; un permiso nuevo de una versión posterior se concede a los roles que lo traen
 * por defecto, pero no se restauran permisos que el Superadmin haya quitado.
 */
export function seedDatabase(handle: DatabaseHandle, nowIso: string): void {
  const { sqlite } = handle
  handle.transaction(() => {
    const insertRole = sqlite.prepare('INSERT INTO roles (key, name) VALUES (?, ?) ON CONFLICT(key) DO NOTHING')
    for (const key of Object.keys(ROLE_NAMES) as RoleKey[]) insertRole.run(key, ROLE_NAMES[key])

    const roleIds = new Map<RoleKey, number>(
      (sqlite.prepare('SELECT id, key FROM roles').all() as Array<{ id: number; key: RoleKey }>).map((r) => [
        r.key,
        r.id
      ])
    )

    const findPermission = sqlite.prepare('SELECT id FROM permissions WHERE key = ?')
    const insertPermission = sqlite.prepare('INSERT INTO permissions (key, module, description) VALUES (?, ?, ?)')
    const updatePermission = sqlite.prepare('UPDATE permissions SET module = ?, description = ? WHERE id = ?')
    const grant = sqlite.prepare(
      'INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?) ON CONFLICT DO NOTHING'
    )

    for (const permission of PERMISSIONS) {
      const existing = findPermission.get(permission.key) as { id: number } | undefined
      if (existing) {
        updatePermission.run(permission.module, permission.description, existing.id)
        continue
      }
      const id = Number(insertPermission.run(permission.key, permission.module, permission.description).lastInsertRowid)
      for (const roleKey of Object.keys(DEFAULT_ROLE_PERMISSIONS) as RoleKey[]) {
        if ((DEFAULT_ROLE_PERMISSIONS[roleKey] as string[]).includes(permission.key)) {
          grant.run(roleIds.get(roleKey), id)
        }
      }
    }

    // El Superadmin siempre conserva todos los permisos.
    sqlite
      .prepare(
        'INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE true ON CONFLICT DO NOTHING'
      )
      .run(roleIds.get('superadmin'))

    const insertUnit = sqlite.prepare(
      'INSERT INTO units (code, name, base_unit, factor) VALUES (?, ?, ?, ?) ON CONFLICT(code) DO NOTHING'
    )
    for (const u of SEED_UNITS) insertUnit.run(u.code, u.name, u.baseUnit, u.factor)

    const insertSetting = sqlite.prepare(
      'INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES (?, ?, NULL, ?) ON CONFLICT(key) DO NOTHING'
    )
    for (const key of SETTING_KEYS) insertSetting.run(key, JSON.stringify(DEFAULT_SETTINGS[key]), nowIso)

    const insertSequence = sqlite.prepare(
      'INSERT INTO sequences (name, last_value) VALUES (?, 0) ON CONFLICT(name) DO NOTHING'
    )
    for (const name of SEED_SEQUENCES) insertSequence.run(name)
  })
}

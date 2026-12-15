/**
 * Catálogo de permisos (RF-002) y permisos por defecto de cada rol.
 * Las claves son la única fuente de verdad: la semilla, los servicios y la interfaz las importan de aquí.
 */
export type RoleKey = 'superadmin' | 'admin' | 'seller'

export const ROLE_NAMES: Record<RoleKey, string> = {
  superadmin: 'Superadmin',
  admin: 'Administrador',
  seller: 'Vendedor'
}

export interface PermissionDef {
  key: string
  module: string
  description: string
  /** Solo el rol Superadmin puede tenerlo; no se puede asignar a otros roles. */
  superadminOnly?: boolean
}

export const PERMISSIONS = [
  { key: 'users.view', module: 'users', description: 'Consultar usuarios' },
  { key: 'users.manage', module: 'users', description: 'Administrar usuarios con rol Vendedor' },
  { key: 'users.manage_admins', module: 'users', description: 'Administrar usuarios con rol Administrador', superadminOnly: true },
  { key: 'roles.manage', module: 'users', description: 'Modificar permisos de los roles', superadminOnly: true },
  { key: 'settings.manage', module: 'settings', description: 'Modificar la configuración general' },
  { key: 'backups.create', module: 'backups', description: 'Crear respaldos manuales' },
  { key: 'backups.restore', module: 'backups', description: 'Restaurar respaldos', superadminOnly: true },
  { key: 'audit.view', module: 'audit', description: 'Consultar la auditoría' },
  { key: 'products.view', module: 'products', description: 'Consultar productos y existencias' },
  { key: 'products.manage', module: 'products', description: 'Crear, editar y desactivar productos' },
  { key: 'prices.manage', module: 'products', description: 'Modificar precios de productos' },
  { key: 'barcodes.manage', module: 'products', description: 'Administrar códigos de barras' },
  { key: 'categories.manage', module: 'products', description: 'Administrar categorías' },
  { key: 'inventory.view', module: 'inventory', description: 'Consultar lotes, movimientos y alertas' },
  { key: 'inventory.receive', module: 'inventory', description: 'Registrar entradas de mercancía' },
  { key: 'inventory.adjust', module: 'inventory', description: 'Ajustes y mermas de inventario' },
  { key: 'sales.create', module: 'sales', description: 'Vender, cobrar e imprimir ticket' },
  { key: 'sales.wholesale', module: 'sales', description: 'Aplicar precio de mayoreo' },
  { key: 'sales.discount_override', module: 'sales', description: 'Autorizar descuentos sobre el límite del rol' },
  { key: 'sales.cancel', module: 'sales', description: 'Cancelar ventas' },
  { key: 'sales.refund', module: 'sales', description: 'Registrar devoluciones' },
  { key: 'cash.open', module: 'cash', description: 'Abrir y cerrar caja' },
  { key: 'cash.movements', module: 'cash', description: 'Registrar entradas y salidas de efectivo' },
  { key: 'payments.verify', module: 'cash', description: 'Verificar transferencias' },
  { key: 'reports.global', module: 'reports', description: 'Reportes globales' },
  { key: 'reports.own', module: 'reports', description: 'Reportes de sus ventas y su caja' }
] as const satisfies readonly PermissionDef[]

export type PermissionKey = (typeof PERMISSIONS)[number]['key']

export const ALL_PERMISSION_KEYS: PermissionKey[] = PERMISSIONS.map((p) => p.key)

export const SUPERADMIN_ONLY: ReadonlySet<string> = new Set(
  PERMISSIONS.filter((p: PermissionDef) => p.superadminOnly).map((p) => p.key)
)

export function isPermissionKey(value: string): value is PermissionKey {
  return (ALL_PERMISSION_KEYS as string[]).includes(value)
}

/** Permisos por defecto de la tabla de RF-002. */
export const DEFAULT_ROLE_PERMISSIONS: Record<RoleKey, PermissionKey[]> = {
  superadmin: ALL_PERMISSION_KEYS,
  admin: [
    'users.view',
    'users.manage',
    'backups.create',
    'products.view',
    'products.manage',
    'prices.manage',
    'barcodes.manage',
    'categories.manage',
    'inventory.view',
    'inventory.receive',
    'inventory.adjust',
    'sales.create',
    'sales.wholesale',
    'sales.discount_override',
    'sales.cancel',
    'sales.refund',
    'cash.open',
    'cash.movements',
    'payments.verify',
    'reports.global',
    'reports.own'
  ],
  seller: ['products.view', 'sales.create', 'reports.own']
}

export const MODULE_LABELS: Record<string, string> = {
  users: 'Usuarios y permisos',
  settings: 'Configuración',
  backups: 'Respaldos',
  audit: 'Auditoría',
  products: 'Productos y precios',
  inventory: 'Inventario',
  sales: 'Ventas',
  cash: 'Caja y pagos',
  reports: 'Reportes'
}

/**
 * Bloque 4A: quién ve las alertas de stock mínimo (contador de la barra superior y aviso tras la venta).
 * Un mismo criterio en Main y en la interfaz: permiso de inventario o de productos.
 */
export const STOCK_ALERT_PERMISSIONS: PermissionKey[] = ['inventory.view', 'products.view']

export function canSeeStockAlerts(has: (permission: PermissionKey) => boolean): boolean {
  return STOCK_ALERT_PERMISSIONS.some((p) => has(p))
}

/**
 * Bloque 4B: quién consulta el reporte de inventario valorizado (costos y márgenes). Un mismo criterio en
 * Main y en la interfaz: consultar inventario o tener reportes globales. `products.view` solo (Vendedor) no basta.
 */
export const INVENTORY_REPORT_PERMISSIONS: PermissionKey[] = ['inventory.view', 'reports.global']

export function canSeeInventoryReport(has: (permission: PermissionKey) => boolean): boolean {
  return INVENTORY_REPORT_PERMISSIONS.some((p) => has(p))
}

import { z } from 'zod'

function isKnownTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
    return true
  } catch {
    return false
  }
}

/**
 * Configuración general (RF-016). Cada clave se guarda como JSON en app_settings
 * y se valida con su esquema al leer y al escribir.
 */
export const settingsSchemas = {
  'business.info': z.object({
    name: z.string().trim().max(120),
    address: z.string().trim().max(250),
    phone: z.string().trim().max(40),
    taxId: z.string().trim().max(20),
    ticketFooter: z.string().trim().max(250)
  }),
  'ticket.width_mm': z.union([z.literal(58), z.literal(80)]),
  /** Impresora de tickets; null = mostrar el diálogo de impresión de Windows. */
  'ticket.printer_name': z.string().trim().min(1).max(200).nullable(),
  'inventory.expiry_alert_days': z.number().int().min(1).max(365),
  'auth.max_failed_attempts': z.number().int().min(3).max(20),
  'auth.lock_minutes': z.number().int().min(1).max(1440),
  'auth.idle_timeout_minutes': z.number().int().min(1).max(480),
  /** Límite de descuento por rol, en puntos base (100 = 1 %). */
  'sales.discount_limit_bp': z.object({
    superadmin: z.number().int().min(0).max(10000),
    admin: z.number().int().min(0).max(10000),
    seller: z.number().int().min(0).max(10000)
  }),
  /** null = carpeta por defecto: Documentos\POS Desktop\Respaldos. */
  'backups.directory': z.string().trim().min(3).max(500).nullable(),
  'backups.retention': z.number().int().min(1).max(365),
  /** Zona IANA; una desconocida para Intl rompería el ticket y las fechas, así que se rechaza al guardar. */
  'app.timezone': z.string().min(3).max(64).refine(isKnownTimeZone, 'Zona horaria desconocida')
} as const

export type SettingKey = keyof typeof settingsSchemas
export type SettingValue<K extends SettingKey> = z.infer<(typeof settingsSchemas)[K]>
export type AppSettings = { [K in SettingKey]: SettingValue<K> }

export const DEFAULT_SETTINGS: AppSettings = {
  'business.info': { name: '', address: '', phone: '', taxId: '', ticketFooter: 'Gracias por su compra' },
  'ticket.width_mm': 80,
  'ticket.printer_name': null,
  'inventory.expiry_alert_days': 7,
  'auth.max_failed_attempts': 5,
  'auth.lock_minutes': 15,
  'auth.idle_timeout_minutes': 30,
  'sales.discount_limit_bp': { superadmin: 10000, admin: 10000, seller: 500 },
  'backups.directory': null,
  'backups.retention': 30,
  'app.timezone': 'America/Mexico_City'
}

export const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS) as SettingKey[]

export function isSettingKey(value: string): value is SettingKey {
  return value in settingsSchemas
}

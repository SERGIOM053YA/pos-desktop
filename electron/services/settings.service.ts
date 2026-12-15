import {
  DEFAULT_SETTINGS,
  paperForWidth,
  SETTING_KEYS,
  settingsSchemas,
  widthForPaper,
  type AppSettings,
  type SettingKey,
  type SettingValue
} from '@shared/settings'
import type { AccessService } from './access.service'
import type { AuditService } from './audit.service'
import type { ServiceContext } from './context'
import { validation } from './errors'

/**
 * Bloque 4A: `ticket.paper_size` es la fuente de verdad y `ticket.width_mm` (contrato anterior) le sigue.
 * - Si llega el papel, el ancho se fija a su equivalente (58 mm → 58; 80 mm y Carta → 80).
 * - Si solo llega el ancho (cliente anterior): mientras el papel no esté guardado se deduce del ancho al leer
 *   (no hace falta escribirlo); si ya está guardado, pasa a ese rollo, salvo que sea Carta y el ancho 80.
 * Devuelve las claves derivadas: se guardan, pero se auditan solo a través de la clave que envió el usuario.
 */
export function syncTicketPaper(
  parsed: Array<[SettingKey, unknown]>,
  currentPaper: AppSettings['ticket.paper_size'],
  paperStored: boolean
): Set<SettingKey> {
  const derived = new Set<SettingKey>()
  const index = (key: SettingKey) => parsed.findIndex(([k]) => k === key)
  const paperAt = index('ticket.paper_size')
  const widthAt = index('ticket.width_mm')
  if (paperAt >= 0) {
    const width = widthForPaper(parsed[paperAt]![1] as AppSettings['ticket.paper_size'])
    if (widthAt >= 0) parsed[widthAt] = ['ticket.width_mm', width]
    else {
      parsed.push(['ticket.width_mm', width])
      derived.add('ticket.width_mm')
    }
    return derived
  }
  if (widthAt >= 0 && paperStored) {
    const width = parsed[widthAt]![1] as AppSettings['ticket.width_mm']
    const paper = currentPaper === 'letter' && width === 80 ? 'letter' : paperForWidth(width)
    parsed.push(['ticket.paper_size', paper])
    derived.add('ticket.paper_size')
  }
  return derived
}

/** Configuración general (RF-016) con validación por clave. */
export class SettingsService {
  constructor(
    private readonly ctx: ServiceContext,
    private readonly access: AccessService,
    private readonly audit: AuditService
  ) {}

  /** Lectura interna (sin permiso): la usan otros servicios. Un valor corrupto cae al valor por defecto. */
  get<K extends SettingKey>(key: K): SettingValue<K> {
    const raw = this.ctx.repos.settings.get(key)
    // Bloque 4A: una instalación anterior sin `ticket.paper_size` conserva el rollo que ya tenía configurado.
    if (raw === undefined && key === 'ticket.paper_size') return paperForWidth(this.get('ticket.width_mm')) as SettingValue<K>
    if (raw === undefined) return DEFAULT_SETTINGS[key]
    try {
      const parsed = settingsSchemas[key].safeParse(JSON.parse(raw))
      return parsed.success ? (parsed.data as SettingValue<K>) : DEFAULT_SETTINGS[key]
    } catch {
      return DEFAULT_SETTINGS[key]
    }
  }

  getAll(): AppSettings {
    const out = {} as Record<SettingKey, unknown>
    for (const key of SETTING_KEYS) out[key] = this.get(key)
    return out as AppSettings
  }

  update(actorId: number, values: Partial<Record<string, unknown>>): AppSettings {
    const actor = this.access.require(actorId, 'settings.manage')
    const parsed: Array<[SettingKey, unknown]> = []
    for (const [key, value] of Object.entries(values)) {
      if (!(key in settingsSchemas)) throw validation(`Configuración desconocida: ${key}`)
      const result = settingsSchemas[key as SettingKey].safeParse(value)
      if (!result.success) throw validation(`Valor inválido para ${key}`, { [key]: result.error.issues[0]?.message ?? 'inválido' })
      parsed.push([key as SettingKey, result.data])
    }
    const derived = syncTicketPaper(parsed, this.get('ticket.paper_size'), this.ctx.repos.settings.get('ticket.paper_size') !== undefined)
    const now = this.ctx.clock.now().toISOString()
    this.ctx.handle.transaction(() => {
      for (const [key, value] of parsed) {
        const before = this.get(key)
        if (JSON.stringify(before) === JSON.stringify(value)) continue
        this.ctx.repos.settings.set(key, JSON.stringify(value), actor.userId, now)
        // Un valor derivado (ancho <-> papel) acompaña al que envió el usuario y ya queda en su auditoría.
        if (derived.has(key)) continue
        this.audit.log({
          userId: actor.userId,
          action: 'settings.updated',
          module: 'settings',
          entity: 'app_settings',
          oldData: { key, value: before },
          newData: { key, value }
        })
      }
    })
    return this.getAll()
  }
}

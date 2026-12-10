import { DEFAULT_SETTINGS, SETTING_KEYS, settingsSchemas, type AppSettings, type SettingKey, type SettingValue } from '@shared/settings'
import type { AccessService } from './access.service'
import type { AuditService } from './audit.service'
import type { ServiceContext } from './context'
import { validation } from './errors'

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
    const now = this.ctx.clock.now().toISOString()
    this.ctx.handle.transaction(() => {
      for (const [key, value] of parsed) {
        const before = this.get(key)
        if (JSON.stringify(before) === JSON.stringify(value)) continue
        this.ctx.repos.settings.set(key, JSON.stringify(value), actor.userId, now)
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

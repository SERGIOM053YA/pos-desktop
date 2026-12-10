import { auditQuerySchema, saveCsvSchema } from '@shared/schemas'
import type { AuditFilterOptions, AuditPage } from '@shared/types'
import type { AuditQueryRepository } from '../database/repositories/audit-query.repository'
import { addDays, startOfLocalDayUtc } from '../lib/time'
import type { AccessService } from './access.service'
import type { AuditService } from './audit.service'
import { forbidden } from './errors'
import type { SettingsService } from './settings.service'

const parseJson = (value: string | null): unknown => {
  if (value === null) return null
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

/** Qué permiso exige exportar cada reporte a CSV. */
const EXPORT_PERMISSIONS: Record<string, Array<'reports.global' | 'reports.own' | 'audit.view'>> = {
  sales: ['reports.global', 'reports.own'],
  audit: ['audit.view']
}

/** Visor de auditoría (RF-013, CA-017) y registro de exportaciones. Requiere `audit.view`. */
export class AuditViewService {
  constructor(
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly repo: AuditQueryRepository
  ) {}

  list(actorId: number, input: unknown): AuditPage {
    const data = auditQuerySchema.parse(input ?? {})
    this.access.require(actorId, 'audit.view')
    const tz = this.settings.get('app.timezone')
    const filter = {
      fromIso: data.from === null ? null : startOfLocalDayUtc(data.from, tz),
      toIso: data.to === null ? null : startOfLocalDayUtc(addDays(data.to, 1), tz),
      userId: data.userId,
      module: data.module,
      action: data.action,
      entity: data.entity,
      entityId: data.entityId
    }
    return {
      total: this.repo.count(filter),
      items: this.repo.list(filter, data.limit, data.offset).map((r) => ({
        ...r,
        oldData: parseJson(r.oldData),
        newData: parseJson(r.newData)
      }))
    }
  }

  filterOptions(actorId: number): AuditFilterOptions {
    this.access.require(actorId, 'audit.view')
    return { users: this.repo.users(), modules: this.repo.modules() }
  }

  /**
   * Valida una exportación CSV antes de que Main abra el diálogo de guardado, y la deja en auditoría
   * cuando se guarda. Devuelve los datos validados.
   */
  authorizeExport(actorId: number, input: unknown) {
    const data = saveCsvSchema.parse(input)
    const needs = EXPORT_PERMISSIONS[data.report]
    if (!needs) throw forbidden('Reporte desconocido')
    this.access.requireAny(actorId, needs)
    return data
  }

  logExport(actorId: number, report: string, fileName: string, bytes: number): void {
    this.audit.log({
      userId: actorId,
      action: 'report.exported',
      module: 'reports',
      entity: 'reports',
      newData: { report, file: fileName, bytes }
    })
  }
}

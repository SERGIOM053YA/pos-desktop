import type { ServiceContext } from './context'

export interface AuditEntry {
  userId: number | null
  authorizedBy?: number | null
  action: string
  module: string
  entity: string
  entityId?: number | null
  oldData?: unknown
  newData?: unknown
  reason?: string | null
}

const SENSITIVE_KEYS = new Set([
  'password',
  'passwordHash',
  'password_hash',
  'temporaryPassword',
  'newPassword',
  'currentPassword',
  'recoveryCode',
  'recoveryCodeHash',
  'recovery_code_hash',
  // Bloque 4C: secretos de la nube.
  'passphrase',
  'appPassword'
])

/** Quita contraseñas y códigos de cualquier objeto antes de registrarlo. */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      if (!SENSITIVE_KEYS.has(k)) out[k] = redact(v)
    }
    return out
  }
  return value
}

/**
 * RF-013 / RN-018: cada operación sensible registra quién, qué, cuándo, antes, después y motivo.
 * Se llama dentro de la transacción de la operación: si la operación falla, tampoco queda el registro.
 */
export class AuditService {
  constructor(private readonly ctx: ServiceContext) {}

  log(entry: AuditEntry): number {
    const toJson = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(redact(v)))
    return this.ctx.repos.audit.insert({
      userId: entry.userId,
      authorizedBy: entry.authorizedBy ?? null,
      action: entry.action,
      module: entry.module,
      entity: entry.entity,
      entityId: entry.entityId ?? null,
      oldData: toJson(entry.oldData),
      newData: toJson(entry.newData),
      reason: entry.reason ?? null,
      createdAt: this.ctx.clock.now().toISOString()
    })
  }
}

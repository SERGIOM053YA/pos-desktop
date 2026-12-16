import { readFileSync, renameSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { activateLicenseSchema } from '@shared/schemas'
import type { LicenseState, LicenseStatus, LicenseType } from '@shared/types'
import type { AccessService } from './access.service'
import type { AuditService } from './audit.service'
import type { ServiceContext } from './context'
import { AppError } from './errors'
import { verifyLicense, type LicensePayload } from './license-token'

/** Datos del equipo que el servicio no puede deducir de la base. */
export interface LicenseEnvironment {
  /** Huella de este equipo (machine-id.ts). */
  machineId: string
  /** Llave pública Ed25519 (PEM). En producción, license-public-key.ts; en pruebas, una generada al vuelo. */
  publicKeyPem: string
  /** Copia de respaldo del estado en userData (detecta reinicios simples de la base); null = sin copia. */
  mirrorFile: string | null
}

export const TRIAL_DAYS = 30
export const GRACE_DAYS = 5
export const WARNING_DAYS = 7
/** Retroceso del reloj tolerado (cambios de horario, ajustes NTP). */
export const CLOCK_TOLERANCE_MS = 60 * 60 * 1000
/** La marca monotónica se escribe como mucho una vez por minuto. */
const LAST_SEEN_WRITE_MS = 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

interface StateRow {
  licenseToken: string | null
  trialStartedAt: string
  trialMachineId: string
  lastSeenAt: string
}

interface Mirror {
  v: 1
  machineId: string
  trialStartedAt: string
  lastSeenAt: string
  licenseToken: string | null
}

const TYPE_LABEL: Record<LicenseType, string> = {
  trial: 'Prueba de 30 días',
  owner_permanent: 'Permanente (Dueño)',
  monthly: 'Mensual',
  annual: 'Anual'
}

const time = (iso: string | null | undefined): number | null => {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isNaN(t) ? null : t
}
/** Hasta cuándo sirve una licencia: sin vencimiento cuenta como infinito. */
const reach = (p: LicensePayload) => (p.expiresAt === null ? Number.POSITIVE_INFINITY : Date.parse(p.expiresAt))
const maxOf = (...values: Array<number | null>) => Math.max(...values.filter((v): v is number => v !== null))
const minOf = (...values: Array<number | null>) => Math.min(...values.filter((v): v is number => v !== null))

/**
 * Bloque 4C: licenciamiento offline con Ed25519.
 * - Prueba de 30 días desde el primer arranque. Su inicio es el más antiguo entre la base, la copia en
 *   userData y el primer registro de auditoría (que es de solo inserción): borrar la fila o la copia no
 *   reinicia la prueba.
 * - Licencias firmadas (permanente del dueño, mensual, anual) atadas a la huella del equipo; la firma se
 *   verifica en cada evaluación, nunca se confía en lo guardado.
 * - Mensual/anual: 5 días de gracia tras vencer; después, solo lectura.
 * - Reloj: si la hora actual es más de 1 h anterior a la última vista (marca monotónica, última venta o
 *   último registro de auditoría), el estado pasa a `clock_tampered` (solo lectura) hasta corregirla.
 * El modo solo lectura lo aplica el Main Process en la capa IPC (ver ipc/license-policy.ts).
 */
export class LicenseService {
  private mirrorCache: Mirror | null | undefined = undefined

  constructor(
    private readonly ctx: ServiceContext,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly env: LicenseEnvironment
  ) {}

  get machineId(): string {
    return this.env.machineId
  }

  /** Crea el estado de prueba en el primer arranque (idempotente). */
  initialize(): void {
    this.evaluate()
  }

  /** Estado actual. Puede actualizar la marca monotónica. */
  status(): LicenseStatus {
    return this.evaluate()
  }

  /** Para escrituras operativas: lanza LICENSE_READ_ONLY si la licencia no las permite. */
  assertWritable(): void {
    const status = this.evaluate()
    if (!status.writable) throw new AppError('LICENSE_READ_ONLY', `${status.message} Puedes consultar, generar reportes y respaldos, o activar una licencia.`)
  }

  /** Activa una licencia firmada pegada por el usuario (settings.manage). */
  activate(actorId: number, input: unknown): LicenseStatus {
    const actor = this.access.require(actorId, 'settings.manage')
    const { token } = activateLicenseSchema.parse(input)
    const verified = verifyLicense(token, this.env.publicKeyPem, this.env.machineId)
    if (!verified.ok) throw new AppError('LICENSE_INVALID', verified.message)
    const payload = verified.payload
    const now = this.ctx.clock.now().getTime()
    if (Date.parse(payload.issuedAt) - now > CLOCK_TOLERANCE_MS) {
      throw new AppError('LICENSE_INVALID', 'La licencia se emitió después de la fecha de este equipo: corrige la fecha y la hora de Windows')
    }
    const evaluated = this.licenseDates(payload, now)
    if (evaluated.state === 'read_only') {
      throw new AppError('LICENSE_INVALID', 'Esa licencia ya venció (incluido el periodo de gracia). Pide una nueva al dueño.')
    }
    const trimmed = token.trim()
    this.ctx.handle.transaction(() => {
      const row = this.ensureRow(now)
      const lastSeen = new Date(maxOf(time(row.lastSeenAt), Date.parse(payload.issuedAt))).toISOString()
      this.ctx.handle.sqlite
        .prepare('UPDATE license_state SET license_token = ?, last_seen_at = ?, updated_at = ? WHERE id = 1')
        .run(trimmed, lastSeen, new Date(now).toISOString())
      this.audit.log({
        userId: actor.userId,
        action: 'license.activated',
        module: 'settings',
        entity: 'license_state',
        entityId: 1,
        newData: { licenseId: payload.id, type: payload.type, customer: payload.customer, expiresAt: payload.expiresAt }
      })
    })
    this.writeMirror({ licenseToken: trimmed })
    return this.evaluate()
  }

  // ---------------------------------------------------------------------------

  private evaluate(): LicenseStatus {
    const now = this.ctx.clock.now().getTime()
    const row = this.ensureRow(now)
    const mirror = this.readMirror()

    // Prueba: el inicio más antiguo conocido; la actividad registrada no puede ser anterior a la prueba.
    const firstActivity = this.scalar('SELECT MIN(created_at) AS v FROM audit_logs')
    const trialStart = minOf(time(row.trialStartedAt), time(mirror?.trialStartedAt), time(firstActivity), now)

    // Licencia firmada: la de la base o la de la copia (si la base se restauró a una anterior). Siempre se
    // re-verifica la firma; entre dos válidas gana la de vencimiento más lejano.
    let payload: LicensePayload | null = null
    let invalidStored = false
    for (const token of [row.licenseToken, mirror?.licenseToken ?? null]) {
      if (!token) continue
      const verified = verifyLicense(token, this.env.publicKeyPem, this.env.machineId)
      if (!verified.ok) {
        invalidStored = true
        continue
      }
      if (!payload || reach(verified.payload) > reach(payload)) payload = verified.payload
    }

    // Reloj: la hora no puede ser anterior (más de 1 h) a lo último que este equipo ya vio.
    const lastActivity = maxOf(
      time(this.scalar('SELECT MAX(created_at) AS v FROM audit_logs')),
      time(this.scalar('SELECT MAX(created_at) AS v FROM sales'))
    )
    const reference = maxOf(time(row.lastSeenAt), time(mirror?.lastSeenAt), lastActivity, payload ? Date.parse(payload.issuedAt) : null)
    const tampered = Number.isFinite(reference) && now < reference - CLOCK_TOLERANCE_MS

    if (!tampered) this.touch(row, mirror, now, trialStart)

    const base = payload ? this.licenseDates(payload, now) : this.trialDates(trialStart, now)
    const state: LicenseState = tampered ? 'clock_tampered' : base.state
    const writable = state === 'active' || state === 'grace'
    const type: LicenseType = payload ? payload.type : 'trial'
    const label = TYPE_LABEL[type]
    let message: string
    if (tampered) {
      message = 'La fecha y hora de este equipo están atrasadas respecto a lo último registrado. Corrige la fecha de Windows para volver a operar.'
    } else if (state === 'read_only') {
      message = type === 'trial' ? 'La prueba de 30 días terminó. El sistema está en modo solo lectura.' : `La licencia ${label} venció y terminó el periodo de gracia. El sistema está en modo solo lectura.`
    } else if (state === 'grace') {
      message = `La licencia ${label} venció. Quedan ${base.daysLeft} día(s) de gracia antes del modo solo lectura.`
    } else if (base.daysLeft === null) {
      message = `Licencia ${label} activa.`
    } else {
      message = `${label}: ${base.daysLeft} día(s) restantes.`
    }
    if (invalidStored && !payload) message += ' La licencia guardada no es válida para este equipo.'
    return {
      type,
      state,
      writable,
      machineId: this.env.machineId,
      customer: payload?.customer ?? null,
      licenseId: payload?.id ?? null,
      issuedAt: payload?.issuedAt ?? null,
      expiresAt: base.expiresAt,
      graceEndsAt: base.graceEndsAt,
      daysLeft: base.daysLeft,
      warning: tampered || state !== 'active' || (base.daysLeft !== null && base.daysLeft <= WARNING_DAYS),
      message
    }
  }

  private trialDates(start: number, now: number): { state: LicenseState; expiresAt: string; graceEndsAt: null; daysLeft: number } {
    const end = start + TRIAL_DAYS * DAY_MS
    return {
      state: now < end ? 'active' : 'read_only',
      expiresAt: new Date(end).toISOString(),
      graceEndsAt: null,
      daysLeft: Math.max(0, Math.ceil((end - now) / DAY_MS))
    }
  }

  private licenseDates(
    payload: LicensePayload,
    now: number
  ): { state: LicenseState; expiresAt: string | null; graceEndsAt: string | null; daysLeft: number | null } {
    if (payload.expiresAt === null) return { state: 'active', expiresAt: null, graceEndsAt: null, daysLeft: null }
    const end = Date.parse(payload.expiresAt)
    const graceEnd = end + GRACE_DAYS * DAY_MS
    const graceEndsAt = new Date(graceEnd).toISOString()
    if (now < end) return { state: 'active', expiresAt: payload.expiresAt, graceEndsAt, daysLeft: Math.ceil((end - now) / DAY_MS) }
    if (now < graceEnd) return { state: 'grace', expiresAt: payload.expiresAt, graceEndsAt, daysLeft: Math.ceil((graceEnd - now) / DAY_MS) }
    return { state: 'read_only', expiresAt: payload.expiresAt, graceEndsAt, daysLeft: 0 }
  }

  private scalar(sql: string): string | null {
    const row = this.ctx.handle.sqlite.prepare(sql).get() as { v: string | null } | undefined
    return row?.v ?? null
  }

  private readRow(): StateRow | undefined {
    return this.ctx.handle.sqlite
      .prepare(
        `SELECT license_token AS licenseToken, trial_started_at AS trialStartedAt, trial_machine_id AS trialMachineId,
                last_seen_at AS lastSeenAt FROM license_state WHERE id = 1`
      )
      .get() as StateRow | undefined
  }

  /** Fila única del estado; en el primer arranque (o si alguien la borró) se crea con el inicio más antiguo conocido. */
  private ensureRow(now: number): StateRow {
    const existing = this.readRow()
    if (existing) return existing
    const mirror = this.readMirror()
    const firstActivity = time(this.scalar('SELECT MIN(created_at) AS v FROM audit_logs'))
    const start = new Date(minOf(now, time(mirror?.trialStartedAt), firstActivity)).toISOString()
    const lastSeen = new Date(maxOf(now, time(mirror?.lastSeenAt))).toISOString()
    const token = mirror?.licenseToken ?? null
    this.ctx.handle.sqlite
      .prepare(
        `INSERT OR IGNORE INTO license_state (id, license_token, trial_started_at, trial_machine_id, last_seen_at, updated_at)
         VALUES (1, ?, ?, ?, ?, ?)`
      )
      .run(token, start, this.env.machineId, lastSeen, new Date(now).toISOString())
    const row = this.readRow()!
    this.writeMirror({})
    return row
  }

  /** Avanza la marca monotónica (nunca la retrocede) y mantiene la copia en userData al día. */
  private touch(row: StateRow, mirror: Mirror | null, now: number, trialStart: number): void {
    const last = time(row.lastSeenAt) ?? 0
    const trialIso = new Date(trialStart).toISOString()
    const needsRow = now - last >= LAST_SEEN_WRITE_MS || time(row.trialStartedAt) !== trialStart
    if (needsRow) {
      this.ctx.handle.sqlite
        .prepare('UPDATE license_state SET last_seen_at = MAX(last_seen_at, ?), trial_started_at = ?, updated_at = ? WHERE id = 1')
        .run(new Date(now).toISOString(), trialIso, new Date(now).toISOString())
    }
    const mirrorStale =
      mirror === null ||
      time(mirror.trialStartedAt) !== trialStart ||
      now - (time(mirror.lastSeenAt) ?? 0) >= LAST_SEEN_WRITE_MS ||
      mirror.licenseToken !== (row.licenseToken ?? mirror.licenseToken)
    if (needsRow || mirrorStale) this.writeMirror({})
  }

  private readMirror(): Mirror | null {
    if (this.mirrorCache !== undefined) return this.mirrorCache
    this.mirrorCache = null
    if (!this.env.mirrorFile) return null
    try {
      const data = JSON.parse(readFileSync(this.env.mirrorFile, 'utf8')) as Partial<Mirror>
      if (data && data.v === 1 && typeof data.trialStartedAt === 'string' && typeof data.lastSeenAt === 'string') {
        this.mirrorCache = {
          v: 1,
          machineId: typeof data.machineId === 'string' ? data.machineId : '',
          trialStartedAt: data.trialStartedAt,
          lastSeenAt: data.lastSeenAt,
          licenseToken: typeof data.licenseToken === 'string' ? data.licenseToken : null
        }
      }
    } catch {
      // Sin copia o ilegible: la base es la fuente principal.
    }
    return this.mirrorCache
  }

  /** Escribe la copia con lo que hay en la base (y lo nuevo), sin retroceder fechas. Nunca lanza. */
  private writeMirror(changes: Partial<Pick<Mirror, 'licenseToken'>>): void {
    const row = this.readRow()
    if (!row) return
    const previous = this.readMirror()
    const next: Mirror = {
      v: 1,
      machineId: this.env.machineId,
      trialStartedAt: new Date(minOf(time(row.trialStartedAt), time(previous?.trialStartedAt))).toISOString(),
      lastSeenAt: new Date(maxOf(time(row.lastSeenAt), time(previous?.lastSeenAt))).toISOString(),
      licenseToken: changes.licenseToken !== undefined ? changes.licenseToken : (row.licenseToken ?? previous?.licenseToken ?? null)
    }
    this.mirrorCache = next
    if (!this.env.mirrorFile) return
    const tmp = `${this.env.mirrorFile}.tmp`
    try {
      mkdirSync(dirname(this.env.mirrorFile), { recursive: true })
      writeFileSync(tmp, JSON.stringify(next), 'utf8')
      renameSync(tmp, this.env.mirrorFile)
    } catch {
      try {
        rmSync(tmp, { force: true })
      } catch {
        // Un temporal bloqueado se reemplaza en la siguiente escritura.
      }
    }
  }
}

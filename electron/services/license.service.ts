import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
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
/** Retroceso puntual del reloj tolerado (ajustes de NTP, cambio de pila del BIOS). */
export const CLOCK_TOLERANCE_MS = 60 * 60 * 1000
/**
 * Retroceso ACUMULADO tolerado en toda la vida de la instalación. Atrasar el reloj poco a poco (por
 * ejemplo 59 min cada hora) para «congelar» la fecha también se detecta; las correcciones normales de
 * NTP son de segundos y nunca se acercan a este límite.
 */
export const ROLLBACK_LIMIT_MS = 6 * 60 * 60 * 1000
/** La marca monotónica se escribe como mucho una vez por minuto (los retrocesos, siempre). */
const WRITE_EVERY_MS = 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

interface StateRow {
  licenseToken: string | null
  trialStartedAt: string
  trialMachineId: string
  lastSeenAt: string
  lastObservedAt: string | null
  rollbackMs: number
  floorAuditId: number
  floorSaleId: number
  lastResetIssuedAt: string | null
}

interface Mirror {
  v: 1
  machineId: string
  trialStartedAt: string
  lastSeenAt: string
  rollbackMs: number
  lastResetIssuedAt: string | null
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
const iso = (ms: number) => new Date(ms).toISOString()
const latestIso = (...values: Array<string | null>): string | null => {
  const times = values.map(time).filter((v): v is number => v !== null)
  return times.length > 0 ? iso(Math.max(...times)) : null
}

/**
 * Bloque 4C: licenciamiento offline con Ed25519.
 * - Prueba de 30 días desde el primer arranque. Su inicio es el más antiguo entre la base, la copia en
 *   userData y el primer registro de auditoría (que es de solo inserción): borrar la fila o la copia no
 *   reinicia la prueba. Una base que viene de otro equipo no trae prueba.
 * - Licencias firmadas (permanente del dueño, mensual, anual) atadas a la huella del equipo; la firma se
 *   verifica en cada evaluación, nunca se confía en lo guardado.
 * - Mensual/anual: 5 días de gracia tras vencer; después, solo lectura.
 * - Reloj: `clock_tampered` (solo lectura) si la hora es más de 1 h anterior a la última vista (marca
 *   monotónica, última venta o último registro de auditoría) o si el retroceso acumulado supera 6 h.
 *   Si el reloj se adelantó por error y quedaron registros con fecha futura, el dueño firma un
 *   `clock_reset` para ese equipo (válido 72 h y de un solo uso) que fija una nueva referencia.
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

  /** Activa una licencia firmada, o aplica un ajuste de reloj firmado, pegado por el usuario (settings.manage). */
  activate(actorId: number, input: unknown): LicenseStatus {
    const actor = this.access.require(actorId, 'settings.manage')
    const { token } = activateLicenseSchema.parse(input)
    const verified = verifyLicense(token, this.env.publicKeyPem, this.env.machineId)
    if (!verified.ok) throw new AppError('LICENSE_INVALID', verified.message)
    const payload = verified.payload
    const now = this.ctx.clock.now().getTime()
    if (Date.parse(payload.issuedAt) - now > CLOCK_TOLERANCE_MS) {
      throw new AppError('LICENSE_INVALID', 'La clave se emitió después de la fecha de este equipo: corrige la fecha y la hora de Windows')
    }
    if (payload.type === 'clock_reset') return this.applyClockReset(actor.userId, payload, now)

    const evaluated = this.licenseDates(payload, now)
    if (evaluated.state === 'read_only') {
      throw new AppError('LICENSE_INVALID', 'Esa licencia ya venció (incluido el periodo de gracia). Pide una nueva al dueño.')
    }
    const trimmed = token.trim()
    this.ctx.handle.transaction(() => {
      const row = this.ensureRow(now)
      const lastSeen = iso(maxOf(time(row.lastSeenAt), Date.parse(payload.issuedAt)))
      this.ctx.handle.sqlite
        .prepare('UPDATE license_state SET license_token = ?, last_seen_at = ?, updated_at = ? WHERE id = 1')
        .run(trimmed, lastSeen, iso(now))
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

  /**
   * Ajuste de reloj firmado por el dueño: solo dentro de su ventana (emisión − 1 h … vencimiento). La
   * actividad registrada hasta ahora deja de contar como referencia, la marca monotónica pasa a la hora
   * actual y el retroceso acumulado vuelve a cero. Queda en la auditoría.
   */
  private applyClockReset(userId: number, payload: LicensePayload, now: number): LicenseStatus {
    const issued = Date.parse(payload.issuedAt)
    const from = issued - CLOCK_TOLERANCE_MS
    const until = Date.parse(payload.expiresAt!)
    // Un ajuste se usa UNA sola vez: se rechaza cualquiera emitido igual o antes que el último aplicado. La
    // referencia vive en la base, en la copia de userData y en la auditoría (solo inserción), así que regresar
    // el reloj a la ventana de un ajuste viejo y volver a pegarlo no sirve.
    const lastReset = this.lastResetIssuedAt()
    if (lastReset !== null && issued <= lastReset) {
      throw new AppError('LICENSE_INVALID', 'Ese ajuste de reloj ya se usó en este equipo; pide uno nuevo al dueño')
    }
    if (now < from || now > until) {
      throw new AppError('LICENSE_INVALID', 'El ajuste de reloj ya no es válido (fuera de su ventana de 48 h desde que se emite); pide uno nuevo con la fecha correcta en el equipo')
    }
    const before = this.evaluate()
    this.ctx.handle.transaction(() => {
      this.ensureRow(now)
      const floorAudit = Number(this.scalar('SELECT MAX(id) AS v FROM audit_logs') ?? 0)
      const floorSale = Number(this.scalar('SELECT MAX(id) AS v FROM sales') ?? 0)
      this.ctx.handle.sqlite
        .prepare(
          `UPDATE license_state SET last_seen_at = ?, last_observed_at = ?, rollback_ms = 0, activity_floor_audit_id = ?,
                  activity_floor_sale_id = ?, last_reset_issued_at = ?, updated_at = ? WHERE id = 1`
        )
        .run(iso(now), iso(now), floorAudit, floorSale, payload.issuedAt, iso(now))
      this.audit.log({
        userId,
        action: 'license.clock_reset',
        module: 'settings',
        entity: 'license_state',
        entityId: 1,
        oldData: { state: before.state },
        newData: { resetId: payload.id, issuedAt: payload.issuedAt, floorAuditId: floorAudit, floorSaleId: floorSale }
      })
    })
    this.writeMirror({ reset: { lastSeenAt: iso(now), issuedAt: payload.issuedAt } })
    return this.evaluate()
  }

  /** Emisión del último ajuste de reloj aplicado: el mayor entre la base, la copia y la auditoría. */
  private lastResetIssuedAt(): number | null {
    const audited = this.ctx.handle.sqlite
      .prepare("SELECT new_data AS d FROM audit_logs WHERE action = 'license.clock_reset'")
      .all() as Array<{ d: string | null }>
    const fromAudit = audited.map((r) => {
      try {
        return time((JSON.parse(r.d ?? '{}') as { issuedAt?: string }).issuedAt)
      } catch {
        return null
      }
    })
    const all = [time(this.readRow()?.lastResetIssuedAt), time(this.readMirror()?.lastResetIssuedAt), ...fromAudit].filter((v): v is number => v !== null)
    return all.length > 0 ? Math.max(...all) : null
  }

  // ---------------------------------------------------------------------------

  private evaluate(): LicenseStatus {
    const now = this.ctx.clock.now().getTime()
    const row = this.ensureRow(now)
    const mirror = this.readMirror()

    // Prueba: el inicio más antiguo conocido; la actividad registrada no puede ser anterior a la prueba.
    const firstActivity = this.scalar('SELECT MIN(created_at) AS v FROM audit_logs')
    const trialStart = minOf(time(row.trialStartedAt), time(mirror?.trialStartedAt), time(firstActivity), now)
    const foreignDatabase = row.trialMachineId !== this.env.machineId

    // Licencia firmada: la de la base o la de la copia (si la base se restauró a una anterior). Siempre se
    // re-verifica la firma; entre dos válidas gana la de vencimiento más lejano. Un ajuste de reloj no es licencia.
    let payload: LicensePayload | null = null
    let invalidStored = false
    for (const token of [row.licenseToken, mirror?.licenseToken ?? null]) {
      if (!token) continue
      const verified = verifyLicense(token, this.env.publicKeyPem, this.env.machineId)
      if (!verified.ok || verified.payload.type === 'clock_reset') {
        invalidStored = true
        continue
      }
      if (!payload || reach(verified.payload) > reach(payload)) payload = verified.payload
    }

    // Reloj: la hora no puede ser anterior (más de 1 h) a lo último que este equipo ya vio, y los retrocesos
    // pequeños se acumulan.
    const lastActivity = maxOf(
      time(this.scalar('SELECT MAX(created_at) AS v FROM audit_logs WHERE id > ?', Math.trunc(row.floorAuditId))),
      time(this.scalar('SELECT MAX(created_at) AS v FROM sales WHERE id > ?', Math.trunc(row.floorSaleId)))
    )
    const reference = maxOf(time(row.lastSeenAt), time(mirror?.lastSeenAt), lastActivity, payload ? Date.parse(payload.issuedAt) : null)
    const previous = time(row.lastObservedAt)
    let rollback = Math.max(row.rollbackMs, mirror?.rollbackMs ?? 0)
    if (previous !== null && now < previous) rollback += previous - now
    const tampered = (Number.isFinite(reference) && now < reference - CLOCK_TOLERANCE_MS) || rollback > ROLLBACK_LIMIT_MS

    this.touch(row, mirror, now, trialStart, rollback, previous)

    const base = payload ? this.licenseDates(payload, now) : this.trialDates(foreignDatabase ? Number.NEGATIVE_INFINITY : trialStart, now)
    const state: LicenseState = tampered ? 'clock_tampered' : base.state
    const writable = state === 'active' || state === 'grace'
    const type: LicenseType = payload ? (payload.type as LicenseType) : 'trial'
    const label = TYPE_LABEL[type]
    let message: string
    if (tampered) {
      message = 'La fecha y hora de este equipo están atrasadas respecto a lo último registrado. Corrige la fecha de Windows para volver a operar.'
    } else if (state === 'read_only') {
      message =
        type !== 'trial'
          ? `La licencia ${label} venció y terminó el periodo de gracia. El sistema está en modo solo lectura.`
          : foreignDatabase
            ? 'Esta base de datos viene de otro equipo: activa una licencia para la huella de este equipo. El sistema está en modo solo lectura.'
            : 'La prueba de 30 días terminó. El sistema está en modo solo lectura.'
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

  private trialDates(start: number, now: number): { state: LicenseState; expiresAt: string | null; graceEndsAt: null; daysLeft: number } {
    const end = start + TRIAL_DAYS * DAY_MS
    return {
      state: now < end ? 'active' : 'read_only',
      expiresAt: Number.isFinite(end) ? iso(end) : null,
      graceEndsAt: null,
      daysLeft: Number.isFinite(end) ? Math.max(0, Math.ceil((end - now) / DAY_MS)) : 0
    }
  }

  private licenseDates(
    payload: LicensePayload,
    now: number
  ): { state: LicenseState; expiresAt: string | null; graceEndsAt: string | null; daysLeft: number | null } {
    if (payload.expiresAt === null) return { state: 'active', expiresAt: null, graceEndsAt: null, daysLeft: null }
    const end = Date.parse(payload.expiresAt)
    const graceEnd = end + GRACE_DAYS * DAY_MS
    const graceEndsAt = iso(graceEnd)
    if (now < end) return { state: 'active', expiresAt: payload.expiresAt, graceEndsAt, daysLeft: Math.ceil((end - now) / DAY_MS) }
    if (now < graceEnd) return { state: 'grace', expiresAt: payload.expiresAt, graceEndsAt, daysLeft: Math.ceil((graceEnd - now) / DAY_MS) }
    return { state: 'read_only', expiresAt: payload.expiresAt, graceEndsAt, daysLeft: 0 }
  }

  /** BE-4C-002: los valores siempre van como parámetros enlazados, nunca interpolados en el SQL. */
  private scalar(sql: string, ...params: number[]): string | null {
    const row = this.ctx.handle.sqlite.prepare(sql).get(...params) as { v: string | number | null } | undefined
    return row?.v === null || row?.v === undefined ? null : String(row.v)
  }

  private readRow(): StateRow | undefined {
    return this.ctx.handle.sqlite
      .prepare(
        `SELECT license_token AS licenseToken, trial_started_at AS trialStartedAt, trial_machine_id AS trialMachineId,
                last_seen_at AS lastSeenAt, last_observed_at AS lastObservedAt, rollback_ms AS rollbackMs,
                activity_floor_audit_id AS floorAuditId, activity_floor_sale_id AS floorSaleId,
                last_reset_issued_at AS lastResetIssuedAt
         FROM license_state WHERE id = 1`
      )
      .get() as StateRow | undefined
  }

  /** Fila única del estado; en el primer arranque (o si alguien la borró) se crea con el inicio más antiguo conocido. */
  private ensureRow(now: number): StateRow {
    const existing = this.readRow()
    if (existing) return existing
    const mirror = this.readMirror()
    const firstActivity = time(this.scalar('SELECT MIN(created_at) AS v FROM audit_logs'))
    const start = iso(minOf(now, time(mirror?.trialStartedAt), firstActivity))
    const lastSeen = iso(maxOf(now, time(mirror?.lastSeenAt)))
    this.ctx.handle.sqlite
      .prepare(
        `INSERT OR IGNORE INTO license_state (id, license_token, trial_started_at, trial_machine_id, last_seen_at, last_observed_at, rollback_ms,
                                              last_reset_issued_at, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(mirror?.licenseToken ?? null, start, this.env.machineId, lastSeen, iso(now), mirror?.rollbackMs ?? 0, mirror?.lastResetIssuedAt ?? null, iso(now))
    const row = this.readRow()!
    this.writeMirror({})
    return row
  }

  /** Avanza la marca monotónica (nunca la retrocede), registra retrocesos y mantiene la copia al día. */
  private touch(row: StateRow, mirror: Mirror | null, now: number, trialStart: number, rollback: number, previous: number | null): void {
    const rolledBack = previous !== null && now < previous
    const needsRow =
      rolledBack ||
      previous === null ||
      now - previous >= WRITE_EVERY_MS ||
      rollback !== row.rollbackMs ||
      time(row.trialStartedAt) !== trialStart
    if (needsRow) {
      this.ctx.handle.sqlite
        .prepare(
          `UPDATE license_state SET last_seen_at = MAX(last_seen_at, ?), last_observed_at = ?, rollback_ms = ?, trial_started_at = ?,
                  updated_at = ? WHERE id = 1`
        )
        .run(iso(now), iso(now), rollback, iso(trialStart), iso(now))
    }
    const mirrorStale =
      mirror === null ||
      time(mirror.trialStartedAt) !== trialStart ||
      mirror.rollbackMs !== rollback ||
      now - (time(mirror.lastSeenAt) ?? 0) >= WRITE_EVERY_MS ||
      (row.licenseToken !== null && mirror.licenseToken !== row.licenseToken) ||
      (row.lastResetIssuedAt !== null && mirror.lastResetIssuedAt !== row.lastResetIssuedAt)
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
          rollbackMs: typeof data.rollbackMs === 'number' && Number.isFinite(data.rollbackMs) ? data.rollbackMs : 0,
          lastResetIssuedAt: typeof data.lastResetIssuedAt === 'string' ? data.lastResetIssuedAt : null,
          licenseToken: typeof data.licenseToken === 'string' ? data.licenseToken : null
        }
      }
    } catch {
      // Sin copia o ilegible: la base es la fuente principal.
    }
    return this.mirrorCache
  }

  /**
   * Escribe la copia con lo que hay en la base, sin retroceder fechas ni el retroceso acumulado (salvo un
   * ajuste de reloj firmado, `reset`). Nunca lanza.
   */
  private writeMirror(changes: { licenseToken?: string; reset?: { lastSeenAt: string; issuedAt: string } }): void {
    const row = this.readRow()
    if (!row) return
    const previous = this.readMirror()
    const next: Mirror = {
      v: 1,
      machineId: this.env.machineId,
      trialStartedAt: iso(minOf(time(row.trialStartedAt), time(previous?.trialStartedAt))),
      lastSeenAt: changes.reset ? changes.reset.lastSeenAt : iso(maxOf(time(row.lastSeenAt), time(previous?.lastSeenAt))),
      rollbackMs: changes.reset ? 0 : Math.max(row.rollbackMs, previous?.rollbackMs ?? 0),
      lastResetIssuedAt: latestIso(row.lastResetIssuedAt, previous?.lastResetIssuedAt ?? null, changes.reset?.issuedAt ?? null),
      licenseToken: changes.licenseToken ?? row.licenseToken ?? previous?.licenseToken ?? null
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

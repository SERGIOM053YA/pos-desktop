import { createHash } from 'node:crypto'
import { copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { backupSourceSchema, restoreBackupSchema } from '@shared/schemas'
import type { BackupDto, BackupInspection, BackupStatus, BackupTrigger, RestoreResult } from '@shared/types'
import { checkIntegrity, openDatabase, schemaVersion, type IntegrityReport } from '../database/connection'
import type { BackupListRow } from '../database/repositories/backup.repository'
import type { AccessService } from './access.service'
import type { AuditService } from './audit.service'
import type { ServiceContext } from './context'
import { AppError, forbidden, notFound, validation } from './errors'
import type { SettingsService } from './settings.service'

/** Datos del equipo que el servicio no puede deducir de la base. */
export interface BackupEnvironment {
  /** Archivo de la base en uso; null si es una base en memoria (pruebas). */
  dbFile: string | null
  /** Carpeta por defecto: Documentos\POS Desktop\Respaldos (fuera de userData). */
  defaultDirectory: string
}

/** Tablas mínimas para reconocer una base del POS. */
const POS_TABLES = ['__drizzle_migrations', 'users', 'sales', 'backups', 'audit_logs']

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  // Bloque 4C: se espera a 'close' (no solo a 'end'): el descriptor ya se liberó cuando se devuelve el hash.
  // En Windows un descriptor aún abierto hace fallar con EPERM el renombrado o borrado que sigue.
  await new Promise<void>((resolvePromise, reject) => {
    // Bloque 4B: se espera a «close» (no a «end») para que el descriptor ya esté cerrado al volver; en
    // Windows un descriptor abierto hace fallar el renombrado o el borrado inmediato con EPERM.
    let failed = false
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', (error) => {
        failed = true
        reject(error)
      })
      .on('close', () => {
        if (!failed) resolvePromise()
      })
  })
  return hash.digest('hex')
}

/** Revisa un archivo SQLite sin modificarlo (solo lectura). */
export function inspectSqliteFile(path: string): {
  integrity: IntegrityReport
  schemaVersion: string
  isPosDatabase: boolean
  salesCount: number | null
  lastSaleAt: string | null
} {
  let db: Database.Database | null = null
  try {
    db = new Database(path, { readonly: true, fileMustExist: true })
    const tables = new Set(
      (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map((r) => r.name)
    )
    const isPosDatabase = POS_TABLES.every((t) => tables.has(t))
    const integrity = checkIntegrity(db)
    let salesCount: number | null = null
    let lastSaleAt: string | null = null
    if (isPosDatabase) {
      const row = db
        .prepare(`SELECT count(*) AS n, MAX(completed_at) AS last FROM sales WHERE status <> 'held'`)
        .get() as { n: number; last: string | null }
      salesCount = row.n
      lastSaleAt = row.last
    }
    return { integrity, schemaVersion: schemaVersion(db), isPosDatabase, salesCount, lastSaleAt }
  } catch (error) {
    return {
      integrity: { ok: false, integrity: [error instanceof Error ? error.message : String(error)], foreignKeyViolations: 0 },
      schemaVersion: '0',
      isPosDatabase: false,
      salesCount: null,
      lastSaleAt: null
    }
  } finally {
    db?.close()
  }
}

/**
 * SEC-S3-001: llave para buscar una ruta aprobada. `resolve` quita `..` y unifica separadores; en Windows
 * se ignoran mayúsculas como lo hace NTFS por defecto. Es solo la llave: la decisión final compara la
 * ruta real exacta (ver `realPath`).
 */
export function pathKey(path: string): string {
  const full = resolve(path)
  return process.platform === 'win32' ? full.toLowerCase() : full
}

/**
 * Ruta real del archivo, tal como la guarda el disco: sin enlaces simbólicos ni junctions, sin nombres
 * cortos 8.3 y con sus mayúsculas reales (así se distinguen `A.sqlite` y `a.sqlite` en carpetas NTFS
 * que distinguen mayúsculas). Lanza si el archivo no existe.
 */
export function realPath(path: string): string {
  return realpathSync.native(resolve(path))
}

/** Archivos externos aprobados por usuario; se conservan los más recientes. */
const MAX_APPROVED_FILES = 20

/** Reintenta operaciones de archivo ante bloqueos pasajeros del antivirus de Windows. */
function retryFs<T>(operation: () => T, attempts = 5): T {
  for (let attempt = 1; ; attempt++) {
    try {
      return operation()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (attempt >= attempts || (code !== 'EBUSY' && code !== 'EPERM')) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * attempt)
    }
  }
}

function removeIfExists(path: string): void {
  if (existsSync(path)) retryFs(() => rmSync(path, { force: true }))
}

const stamp = (iso: string) => iso.replace(/[-:]/g, '').replace('T', '-').slice(0, 15)

/**
 * Respaldos y restauración (RF-014, CA-015, CA-016).
 * - La copia se hace con la API de respaldo en línea de SQLite (`sqlite.backup()`): es segura con WAL y
 *   con escrituras concurrentes. Se escribe a un `.partial`, se verifica (integrity_check y
 *   foreign_key_check), se calcula SHA-256 y solo entonces se renombra.
 * - Retención: se conservan los últimos N archivos; el historial queda en la tabla `backups`.
 * - Restaurar exige Superadmin, confirmación y un respaldo previo (`pre_restore`); después la aplicación
 *   se reinicia y aplica migraciones pendientes.
 */
export class BackupService {
  private running: Promise<unknown> | null = null
  private restored = false
  /**
   * SEC-S3-001: archivos externos que cada usuario eligió en el diálogo nativo de Main (`pickFile`).
   * Llave: pathKey; valor: ruta real exacta al momento de elegirla. Solo vive en memoria y por usuario:
   * la interfaz nunca puede aportar una ruta propia. Se olvida al cerrar sesión.
   */
  private readonly approvedFiles = new Map<number, Map<string, string>>()

  constructor(
    private readonly ctx: ServiceContext,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly env: BackupEnvironment
  ) {}

  /** true después de una restauración: la base en uso ya se cerró y la app debe reiniciarse. */
  isRestored(): boolean {
    return this.restored
  }

  directory(): string {
    const configured = this.settings.get('backups.directory')
    const dir = configured ?? this.env.defaultDirectory
    if (!isAbsolute(dir)) {
      throw validation('La carpeta de respaldos debe ser una ruta completa, por ejemplo D:\\Respaldos', {
        'backups.directory': 'Ruta completa'
      })
    }
    return resolve(dir)
  }

  private toDto(row: BackupListRow): BackupDto {
    return {
      id: row.id,
      fileName: basename(row.filePath),
      filePath: row.filePath,
      trigger: row.trigger,
      sizeBytes: row.sizeBytes,
      sha256: row.sha256,
      schemaVersion: row.schemaVersion,
      integrityOk: row.integrityOk,
      userName: row.userName,
      createdAt: row.createdAt,
      exists: existsSync(row.filePath),
      cloudStatus: row.cloudStatus ?? null,
      cloudUploadedAt: row.cloudUploadedAt ?? null,
      cloudError: row.cloudError ?? null
    }
  }

  /** Bloque 4C: respaldo del historial por id (uso interno de Main; sin permiso). */
  getInternal(id: number): BackupDto {
    return this.dtoById(id)
  }

  private dtoById(id: number): BackupDto {
    const row = this.ctx.repos.backups.list(1_000_000).find((r) => r.id === id)
    if (!row) throw notFound('El respaldo')
    return this.toDto(row)
  }

  // ---------------------------------------------------------------------------
  // Consulta

  list(actorId: number): BackupDto[] {
    this.access.requireAny(actorId, ['backups.create', 'backups.restore'])
    return this.ctx.repos.backups.list(500).map((r) => this.toDto(r))
  }

  status(actorId: number): BackupStatus {
    this.access.requireAny(actorId, ['backups.create', 'backups.restore'])
    const last = this.ctx.repos.backups.list(1)[0]
    return {
      directory: this.directory(),
      retention: this.settings.get('backups.retention'),
      lastBackup: last ? this.toDto(last) : null
    }
  }

  // ---------------------------------------------------------------------------
  // Crear

  /** Respaldo manual (backups.create). */
  async createManual(actorId: number): Promise<BackupDto> {
    const actor = this.access.require(actorId, 'backups.create')
    return this.create('manual', actor.userId)
  }

  /** Hay algo que respaldar al cerrar: ya pasó el asistente inicial y no se acaba de restaurar. */
  wantsExitBackup(): boolean {
    return !this.restored && this.ctx.repos.users.count() > 0
  }

  /** Respaldo automático al cerrar la aplicación. No hace nada antes del asistente inicial. */
  async createOnExit(userId: number | null): Promise<BackupDto | null> {
    if (!this.wantsExitBackup()) return null
    return this.create('on_exit', userId)
  }

  /** Bloque 4C: respaldo automático al cerrar caja (solo si la subida automática a la nube está activa). */
  async createOnCashClose(userId: number | null): Promise<BackupDto | null> {
    if (this.restored) return null
    return this.create('cash_close', userId)
  }

  private async create(trigger: BackupTrigger, userId: number | null): Promise<BackupDto> {
    if (this.running) throw new AppError('CONFLICT', 'Ya hay un respaldo en curso')
    const job = this.doCreate(trigger, userId)
    this.running = job
    try {
      return await job
    } finally {
      this.running = null
    }
  }

  private async doCreate(trigger: BackupTrigger, userId: number | null): Promise<BackupDto> {
    const dir = this.directory()
    const nowIso = this.ctx.clock.now().toISOString()
    try {
      mkdirSync(dir, { recursive: true })
    } catch (error) {
      throw this.failure(trigger, userId, `No se pudo crear la carpeta de respaldos ${dir}`, error)
    }
    // Restos de un respaldo interrumpido (por ejemplo, un apagón al cerrar).
    for (const name of readdirSync(dir)) {
      if (name.endsWith('.sqlite.partial')) removeIfExists(join(dir, name))
    }

    let finalPath = join(dir, `pos-respaldo-${stamp(nowIso)}-${trigger}.sqlite`)
    for (let n = 2; existsSync(finalPath); n++) finalPath = join(dir, `pos-respaldo-${stamp(nowIso)}-${trigger}-${n}.sqlite`)
    const partial = `${finalPath}.partial`

    try {
      await this.ctx.handle.sqlite.backup(partial)
      // La copia hereda el modo WAL; se pasa a DELETE para que el respaldo sea un solo archivo
      // autocontenido (sin -wal/-shm) que se pueda mover a una USB.
      const copy = new Database(partial)
      try {
        copy.pragma('journal_mode = DELETE')
      } finally {
        copy.close()
      }
    } catch (error) {
      removeIfExists(partial)
      throw this.failure(trigger, userId, `No se pudo escribir el respaldo en ${dir}`, error)
    }

    const check = inspectSqliteFile(partial)
    if (!check.integrity.ok) {
      removeIfExists(partial)
      throw this.failure(trigger, userId, `La copia no pasó la verificación de integridad: ${check.integrity.integrity.join(', ')}`)
    }
    const sha256 = await sha256File(partial)
    const sizeBytes = statSync(partial).size
    retryFs(() => renameSync(partial, finalPath))

    const id = this.ctx.handle.transaction(() => {
      const backupId = this.ctx.repos.backups.insert({
        filePath: finalPath,
        trigger,
        sizeBytes,
        sha256,
        schemaVersion: check.schemaVersion,
        integrityOk: true,
        userId,
        createdAt: nowIso
      })
      this.audit.log({
        userId,
        action: 'backup.created',
        module: 'backups',
        entity: 'backups',
        entityId: backupId,
        newData: { trigger, file: basename(finalPath), sizeBytes, sha256, schemaVersion: check.schemaVersion }
      })
      return backupId
    })
    this.prune(userId)
    return this.dtoById(id)
  }

  private failure(trigger: BackupTrigger, userId: number | null, message: string, cause?: unknown): AppError {
    const detail = cause instanceof Error ? `: ${cause.message}` : ''
    try {
      this.audit.log({
        userId,
        action: 'backup.failed',
        module: 'backups',
        entity: 'backups',
        newData: { trigger },
        reason: `${message}${detail}`.slice(0, 500)
      })
    } catch {
      // Si ni siquiera se puede escribir en la base, el error original es lo importante.
    }
    return new AppError('BACKUP_FAILED', message)
  }

  /** Retención: borra los archivos más antiguos que excedan `backups.retention`. El historial se conserva. */
  private prune(userId: number | null): void {
    const keep = this.settings.get('backups.retention')
    const existing = this.ctx.repos.backups.list(1_000_000).filter((r) => existsSync(r.filePath))
    const removed: string[] = []
    for (const row of existing.slice(keep)) {
      try {
        retryFs(() => rmSync(row.filePath, { force: true }))
        removed.push(basename(row.filePath))
      } catch {
        // Un archivo bloqueado se intentará borrar en el siguiente respaldo.
      }
    }
    if (removed.length > 0) {
      this.audit.log({
        userId,
        action: 'backup.pruned',
        module: 'backups',
        entity: 'backups',
        newData: { retention: keep, removed }
      })
    }
  }

  // ---------------------------------------------------------------------------
  // Verificar y restaurar

  /**
   * SEC-S3-001: abre el diálogo nativo (lo provee Main) y aprueba el archivo elegido para este usuario.
   * Solo con backups.restore: sin ese permiso no se puede leer ningún archivo fuera del historial.
   */
  async pickExternalFile(actorId: number, picker: () => Promise<string | null>): Promise<string | null> {
    const actor = this.access.require(actorId, 'backups.restore')
    const picked = await picker()
    if (!picked) return null
    if (!isAbsolute(picked)) throw validation('La ruta del archivo debe ser completa')
    let real: string
    try {
      real = realPath(picked)
    } catch {
      throw notFound('El archivo')
    }
    const files = this.approvedFiles.get(actor.userId) ?? new Map<string, string>()
    files.delete(pathKey(picked))
    files.set(pathKey(picked), real)
    while (files.size > MAX_APPROVED_FILES) files.delete(files.keys().next().value!)
    this.approvedFiles.set(actor.userId, files)
    return picked
  }

  /** Ruta real de un archivo externo aprobado; FORBIDDEN si no salió del diálogo o cambió desde entonces. */
  private approvedPath(actorId: number, filePath: string): string {
    if (!isAbsolute(filePath)) throw validation('La ruta del archivo debe ser completa')
    const approvedReal = this.approvedFiles.get(actorId)?.get(pathKey(filePath))
    // Se rechaza antes de tocar el disco: no se revela si existen rutas arbitrarias.
    if (approvedReal === undefined) throw forbidden('Elige el archivo con el botón «Restaurar desde archivo…»')
    let real: string
    try {
      real = realPath(filePath)
    } catch {
      throw notFound('El archivo')
    }
    // Comparación exacta: si la ruta pedida lleva a otro archivo (enlace o junction cambiados, u otro
    // nombre en una carpeta que distingue mayúsculas), se rechaza. Se devuelve la misma ruta validada.
    if (real !== approvedReal) throw forbidden('El archivo cambió desde que lo elegiste; vuelve a elegirlo')
    return real
  }

  /**
   * La ruta es la base en uso, aunque se llegue por otro camino (junction, nombre 8.3, mayúsculas):
   * se comparan las rutas reales; si alguna no se puede resolver, se compara la forma léxica.
   */
  private isActiveDatabase(path: string, dbFile: string): boolean {
    const canonical = (p: string) => {
      let full: string
      try {
        full = realPath(p)
      } catch {
        full = resolve(p)
      }
      return process.platform === 'win32' ? full.toLowerCase() : full
    }
    return pathKey(path) === pathKey(dbFile) || canonical(path) === canonical(dbFile)
  }

  /** Olvida los archivos externos aprobados por el usuario (al cerrar sesión). */
  forgetApprovedFiles(userId: number): void {
    this.approvedFiles.delete(userId)
  }

  private sourcePath(actorId: number, source: { backupId: number | null; filePath: string | null }): { path: string; recordedSha: string | null } {
    if (source.backupId !== null) {
      const row = this.ctx.repos.backups.find(source.backupId)
      if (!row) throw notFound('El respaldo')
      if (!existsSync(row.filePath)) throw new AppError('NOT_FOUND', `El archivo ${basename(row.filePath)} ya no existe`)
      return { path: row.filePath, recordedSha: row.sha256 }
    }
    const path = this.approvedPath(actorId, source.filePath!)
    if (!statSync(path).isFile()) throw notFound('El archivo')
    return { path, recordedSha: null }
  }

  /** Revisa un respaldo (del historial o externo) sin modificar nada. */
  async inspect(actorId: number, input: unknown): Promise<BackupInspection> {
    const data = backupSourceSchema.parse(input)
    // SEC-S3-001: los archivos externos solo con backups.restore (y aprobados por el diálogo).
    if (data.filePath !== null) this.access.require(actorId, 'backups.restore')
    else this.access.requireAny(actorId, ['backups.create', 'backups.restore'])
    return this.inspectSource(actorId, data)
  }

  private async inspectSource(actorId: number, source: { backupId: number | null; filePath: string | null }): Promise<BackupInspection> {
    const { path, recordedSha } = this.sourcePath(actorId, source)
    const info = inspectSqliteFile(path)
    const sha256 = await sha256File(path)
    const current = schemaVersion(this.ctx.handle.sqlite)
    const hashMatches = recordedSha === null ? null : recordedSha === sha256
    const problems: string[] = []
    if (!info.isPosDatabase) problems.push('El archivo no es una base de datos de POS Desktop')
    if (!info.integrity.ok) problems.push(`Falla la verificación de integridad: ${info.integrity.integrity.join(', ')}`)
    if (hashMatches === false) problems.push('El archivo cambió desde que se creó el respaldo (SHA-256 distinto)')
    if (Number(info.schemaVersion) > Number(current)) {
      problems.push('El respaldo es de una versión más nueva del sistema: actualiza la aplicación antes de restaurarlo')
    }
    if (this.env.dbFile && this.isActiveDatabase(path, this.env.dbFile)) problems.push('Es la base de datos en uso')
    return {
      filePath: path,
      fileName: basename(path),
      sizeBytes: statSync(path).size,
      sha256,
      schemaVersion: info.schemaVersion,
      currentSchemaVersion: current,
      integrityOk: info.integrity.ok,
      integrity: info.integrity.integrity,
      isPosDatabase: info.isPosDatabase,
      hashMatches,
      salesCount: info.salesCount,
      lastSaleAt: info.lastSaleAt,
      restorable: problems.length === 0,
      problems
    }
  }

  /**
   * Restaura un respaldo (CA-016). Al terminar, la base en uso queda cerrada: quien llama debe reiniciar
   * la aplicación, que al arrancar verifica integridad y aplica las migraciones pendientes.
   */
  async restore(actorId: number, input: unknown): Promise<RestoreResult> {
    const data = restoreBackupSchema.parse(input)
    const actor = this.access.require(actorId, 'backups.restore')
    if (actor.roleKey !== 'superadmin') throw forbidden('Solo el Superadmin puede restaurar respaldos')
    const dbFile = this.env.dbFile
    if (!dbFile) throw new AppError('CONFLICT', 'La base en uso no es un archivo: no se puede restaurar')
    if (this.running) throw new AppError('CONFLICT', 'Hay un respaldo en curso; espera a que termine')

    const inspection = await this.inspectSource(actor.userId, data)
    if (!inspection.restorable) throw new AppError('CONFLICT', inspection.problems.join('. '))

    // 1) Respaldo del estado actual: si algo sale mal, de aquí se recupera.
    const preRestore = await this.create('pre_restore', actor.userId)

    // 2) Copia del respaldo junto a la base, verificada, antes de tocar la base en uso.
    const staging = `${dbFile}.restoring`
    removeIfExists(staging)
    copyFileSync(inspection.filePath, staging)
    if ((await sha256File(staging)) !== inspection.sha256) {
      removeIfExists(staging)
      throw new AppError('BACKUP_FAILED', 'La copia del respaldo no coincide con el original; no se restauró nada')
    }
    this.audit.log({
      userId: actor.userId,
      action: 'backup.restore_started',
      module: 'backups',
      entity: 'backups',
      entityId: data.backupId,
      newData: { source: inspection.fileName, sha256: inspection.sha256, preRestore: preRestore.fileName }
    })

    // 3) Reemplazo: se cierra la base (checkpoint del WAL) y se cambia el archivo.
    this.restored = true
    this.ctx.handle.close()
    try {
      removeIfExists(`${dbFile}-wal`)
      removeIfExists(`${dbFile}-shm`)
      retryFs(() => renameSync(staging, dbFile))
    } catch (error) {
      // BE-S3-002: la conexión ya está cerrada y no se reabre aquí (en Windows podría quedar otro handle
      // sobre el archivo). `isRestored()` sigue en true: backups.ipc.ts reinicia la app, que vuelve a abrir
      // la base anterior (intacta: el WAL se volcó al cerrar) y verifica su integridad al arrancar.
      try {
        removeIfExists(staging)
      } catch {
        // Un staging bloqueado se reemplaza en la siguiente restauración.
      }
      throw new AppError(
        'BACKUP_FAILED',
        `No se pudo reemplazar la base de datos (${error instanceof Error ? error.message : String(error)}). La base actual no cambió; la aplicación se reiniciará.`
      )
    }

    // 4) Registro en la base restaurada: el historial y la auditoría de esa base no conocían esta operación.
    try {
      this.recordInRestored(dbFile, actor.userId, actor.username, preRestore, inspection)
    } catch {
      // La restauración ya ocurrió; el registro en la base anterior queda en el respaldo previo.
    }
    return { preRestore, restartRequired: true }
  }

  private recordInRestored(dbFile: string, userId: number, username: string, pre: BackupDto, source: BackupInspection): void {
    const handle = openDatabase(dbFile)
    try {
      const now = this.ctx.clock.now().toISOString()
      const exists = handle.sqlite.prepare('SELECT 1 FROM users WHERE id = ? AND username = ?').get(userId, username)
      const who = exists ? userId : null
      handle.transaction(() => {
        handle.sqlite
          .prepare(
            `INSERT INTO backups (file_path, "trigger", size_bytes, sha256, schema_version, integrity_ok, user_id, created_at)
             VALUES (?, 'pre_restore', ?, ?, ?, 1, ?, ?)`
          )
          .run(pre.filePath, pre.sizeBytes, pre.sha256, pre.schemaVersion, who, pre.createdAt)
        handle.sqlite
          .prepare(
            `INSERT INTO audit_logs (user_id, authorized_by, action, module, entity, entity_id, old_data, new_data, reason, created_at)
             VALUES (?, NULL, 'backup.restored', 'backups', 'backups', NULL, NULL, ?, ?, ?)`
          )
          .run(
            who,
            JSON.stringify({ source: source.fileName, sha256: source.sha256, schemaVersion: source.schemaVersion, preRestore: pre.fileName, by: username }),
            `Restaurado por ${username}`,
            now
          )
      })
    } finally {
      handle.close()
    }
  }
}

import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { CLOUD_FILE_PATTERN, cloudConfigSchema, cloudDownloadSchema, cloudUploadSchema } from '@shared/schemas'
import type { BackupDto, CloudBackupStatus, CloudDownloadResult, CloudRemoteFile, CloudTestResult, CloudUploadResult } from '@shared/types'
import type { Logger } from '../ipc/handler'
import type { AccessService } from './access.service'
import type { AuditService } from './audit.service'
import { BackupCryptoError, decryptBackupFile, encryptBackupFile } from './backup-crypto'
import { sha256File, type BackupService } from './backup.service'
import type { CloudConfig, CloudConfigStore } from './cloud-config'
import type { ServiceContext } from './context'
import { AppError, validation } from './errors'
import { CloudError, parseWebDavBase, WebDavClient } from './webdav-client'

/**
 * BE-4C-001: borra un temporal sin lanzar. En Windows el antivirus puede retener el archivo unos
 * instantes; un temporal huérfano en la carpeta de trabajo no debe convertir en error una subida o
 * una descarga que ya terminó bien (ni tapar el error original si falló).
 */
export function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true })
  } catch {
    // Se ignora a propósito: el temporal está cifrado y solo queda en la carpeta de trabajo de la nube.
  }
}

export interface CloudEnvironment {
  store: CloudConfigStore
  /** Carpeta de trabajo para los archivos cifrados temporales (`<userData>/cloud-work`). */
  workDir: string
  /** Huella del equipo: subcarpeta remota, para que varias tiendas compartan cuenta sin pisarse. */
  machineId: string
  logger?: Logger
  /** Solo pruebas: permite http:// contra un servidor simulado. Nunca se toma de la configuración. */
  allowInsecureHttp?: boolean
  timeoutMs?: number
  /**
   * Plazo TOTAL de una subida (además de la inactividad del socket): un servidor que gotea bytes no debe
   * ocupar la cola para siempre. Por defecto 30 min (5 GB de cuota a ~3 MB/s).
   */
  uploadDeadlineMs?: number
  /** Costo de scrypt (log2 N). Solo las pruebas lo bajan. */
  kdfLog2N?: number
}

/** Carpeta remota bajo la URL base. */
export const REMOTE_ROOT = 'POS-Desktop'
/** Tope de descarga: cuota de 5 GB por usuario. */
const MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024 * 1024
const DEFAULT_UPLOAD_DEADLINE_MS = 30 * 60 * 1000

/**
 * Bloque 4C: respaldo cifrado en la nube por WebDAV (Nextcloud / ownCloud).
 * Toma un respaldo ya verificado por BackupService (sqlite.backup → journal DELETE → integrity_check +
 * foreign_key_check → SHA-256), confirma que el archivo no cambió (SHA-256), lo comprime y cifra con
 * AES-256-GCM (backup-crypto.ts) y lo sube con PUT. Las subidas automáticas corren en segundo plano y
 * nunca bloquean el cobro: un error (sin red, 401, 507…) se registra en el historial y en la auditoría.
 */
export class CloudBackupService {
  private queue: Promise<unknown> = Promise.resolve()
  private pending = 0
  private lastUpload: CloudBackupStatus['lastUpload'] = null

  constructor(
    private readonly ctx: ServiceContext,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly backups: BackupService,
    private readonly env: CloudEnvironment
  ) {}

  // ---------------------------------------------------------------------------
  // Configuración

  status(actorId: number): CloudBackupStatus {
    this.access.requireAny(actorId, ['backups.create', 'backups.restore'])
    return this.snapshot()
  }

  /** Origen HTTPS exacto configurado (para la lista blanca de red de main.ts); null si no hay. */
  allowedOrigin(): string | null {
    // Se consulta en cada petición de red de la ventana: se guarda en memoria y se invalida al configurar.
    if (this.originCache === undefined) this.originCache = this.computeOrigin()
    return this.originCache
  }

  private originCache: string | null | undefined = undefined

  private computeOrigin(): string | null {
    const config = this.env.store.load()
    if (!config) return null
    try {
      const url = parseWebDavBase(config.url, this.env.allowInsecureHttp)
      return url.protocol === 'https:' ? url.origin : null
    } catch {
      return null
    }
  }

  configure(actorId: number, input: unknown): CloudBackupStatus {
    const actor = this.access.require(actorId, 'backups.restore')
    const data = cloudConfigSchema.parse(input)
    if (!this.env.store.available()) {
      throw new AppError('CLOUD_FAILED', 'Este equipo no puede cifrar credenciales (almacén seguro del sistema no disponible); no se guardó nada')
    }
    let url: URL
    try {
      url = parseWebDavBase(data.url, this.env.allowInsecureHttp)
      new WebDavClient({ baseUrl: url.href, username: data.username, password: 'x', allowPrivateNetwork: data.allowPrivateNetwork, allowInsecureHttp: this.env.allowInsecureHttp })
    } catch (error) {
      throw validation(error instanceof Error ? error.message : 'URL no válida', { url: 'URL no válida' })
    }
    const previous = this.env.store.load()
    // La contraseña guardada solo se reutiliza si el servidor (origen) y el usuario no cambiaron: así nadie
    // puede redirigir la credencial existente a otro servidor cambiando solo la URL o el usuario.
    const sameAccount = previous !== null && sameOrigin(previous.url, url) && previous.username === data.username
    const password = data.password ?? (sameAccount ? previous.password : null)
    const passphrase = data.passphrase ?? previous?.passphrase ?? null
    if (!password) {
      throw validation(
        previous && !sameAccount ? 'Cambiaste el servidor o el usuario: vuelve a escribir la contraseña de aplicación' : 'Escribe la contraseña de aplicación',
        { password: 'Requerida' }
      )
    }
    if (!passphrase) throw validation('Escribe la frase de cifrado de los respaldos', { passphrase: 'Requerida' })
    const config: CloudConfig = {
      url: url.href,
      username: data.username,
      password,
      passphrase,
      autoUpload: data.autoUpload,
      remoteRetention: data.remoteRetention,
      allowPrivateNetwork: data.allowPrivateNetwork
    }
    this.env.store.save(config)
    this.originCache = undefined
    this.audit.log({
      userId: actor.userId,
      action: 'backup.cloud_configured',
      module: 'backups',
      entity: 'cloud',
      newData: {
        host: url.host,
        username: data.username,
        autoUpload: data.autoUpload,
        remoteRetention: data.remoteRetention,
        allowPrivateNetwork: data.allowPrivateNetwork,
        passwordChanged: data.password !== null,
        passphraseChanged: data.passphrase !== null
      }
    })
    return this.snapshot()
  }

  clear(actorId: number): CloudBackupStatus {
    const actor = this.access.require(actorId, 'backups.restore')
    this.env.store.clear()
    this.originCache = undefined
    this.audit.log({ userId: actor.userId, action: 'backup.cloud_cleared', module: 'backups', entity: 'cloud' })
    return this.snapshot()
  }

  /** Probar conexión: credenciales (PROPFIND) y permiso de escritura (MKCOL de la carpeta destino). */
  async test(actorId: number): Promise<CloudTestResult> {
    this.access.require(actorId, 'backups.restore')
    const config = this.requireConfig()
    try {
      const client = this.client(config)
      const root = await client.propfind(client.base, 0)
      if (root === null) throw new CloudError('not_found', 'La URL WebDAV no existe en el servidor (404)')
      const folder = await this.ensureFolder(client)
      return { ok: true, remoteFolder: folder.pathname, message: 'Conexión correcta: credenciales válidas y carpeta lista para respaldos' }
    } catch (error) {
      throw toAppError(error)
    }
  }

  // ---------------------------------------------------------------------------
  // Subir

  /** «Subir respaldo ahora»: sin backupId crea un respaldo manual verificado y lo sube. */
  async upload(actorId: number, input: unknown): Promise<CloudUploadResult> {
    const actor = this.access.require(actorId, 'backups.create')
    const { backupId } = cloudUploadSchema.parse(input)
    this.requireConfig()
    const backup = backupId === null ? await this.backups.createManual(actor.userId) : this.backups.getInternal(backupId)
    return this.enqueue(backup, actor.userId)
  }

  /** Tras un respaldo manual: subida automática en segundo plano si está activada. Nunca lanza. */
  afterManualBackup(backup: BackupDto, userId: number): void {
    if (!this.autoEnabled()) return
    void this.enqueue(backup, userId).catch(() => undefined)
  }

  /** Tras cerrar caja: respaldo `cash_close` y subida en segundo plano si está activada. Nunca lanza ni espera. */
  afterCashClose(userId: number): void {
    if (!this.autoEnabled()) return
    void (async () => {
      const backup = await this.backups.createOnCashClose(userId)
      if (backup) await this.enqueue(backup, userId)
    })().catch((error: unknown) => this.env.logger?.error('Respaldo en la nube al cerrar caja falló', sanitize(error)))
  }

  /** Al salir: sube el respaldo `on_exit` si la subida automática está activa. `signal` corta por tiempo. */
  async uploadOnExit(backup: BackupDto, userId: number | null, signal?: AbortSignal): Promise<'uploaded' | 'skipped'> {
    if (!this.autoEnabled()) return 'skipped'
    await this.enqueue(backup, userId, signal)
    return 'uploaded'
  }

  autoEnabled(): boolean {
    const config = this.env.store.load()
    return Boolean(config?.autoUpload)
  }

  private enqueue(backup: BackupDto, userId: number | null, signal?: AbortSignal): Promise<CloudUploadResult> {
    this.pending++
    const job = this.queue.then(() => this.doUpload(backup, userId, signal))
    this.queue = job.catch(() => undefined).finally(() => {
      this.pending--
    })
    return job
  }

  private async doUpload(backup: BackupDto, userId: number | null, signal?: AbortSignal): Promise<CloudUploadResult> {
    const config = this.requireConfig()
    const remoteName = `${backup.fileName}.gz.enc`
    if (!CLOUD_FILE_PATTERN.test(remoteName)) throw new AppError('CLOUD_FAILED', 'Nombre de respaldo no válido para la nube')
    mkdirSync(this.env.workDir, { recursive: true })
    const encrypted = join(this.env.workDir, `${remoteName}.${process.pid}.${Date.now()}`)
    this.ctx.repos.backups.setCloudStatus(backup.id, 'pending')
    try {
      if (!existsSync(backup.filePath)) throw new CloudError('integrity', 'El archivo del respaldo ya no existe en el equipo')
      // El archivo debe ser exactamente el respaldo verificado al crearlo.
      if ((await sha256File(backup.filePath)) !== backup.sha256) {
        throw new CloudError('integrity', 'El archivo del respaldo cambió desde que se creó (SHA-256 distinto); no se sube')
      }
      const { bytes } = await encryptBackupFile(backup.filePath, encrypted, config.passphrase, this.env.kdfLog2N)
      const deadline = AbortSignal.timeout(this.env.uploadDeadlineMs ?? DEFAULT_UPLOAD_DEADLINE_MS)
      const client = this.client(config, signal ? AbortSignal.any([signal, deadline]) : deadline)
      const folder = await this.ensureFolder(client)
      const target = client.urlFor([REMOTE_ROOT, this.env.machineId, remoteName])
      await client.put(target, encrypted, bytes)
      // Verificación: el servidor guardó el archivo completo.
      const stored = await client.propfind(target, 0)
      const size = stored?.[0]?.sizeBytes ?? null
      if (size !== null && size !== bytes) throw new CloudError('integrity', `El servidor guardó ${size} de ${bytes} bytes`)
      const nowIso = this.ctx.clock.now().toISOString()
      const remotePath = target.pathname
      const pruned = await this.pruneRemote(client, folder, config.remoteRetention, userId)
      this.ctx.handle.transaction(() => {
        this.ctx.repos.backups.setCloudStatus(backup.id, 'uploaded', { uploadedAt: nowIso, remotePath })
        this.audit.log({
          userId,
          action: 'backup.cloud_uploaded',
          module: 'backups',
          entity: 'backups',
          entityId: backup.id,
          newData: { file: remoteName, host: client.base.host, encryptedBytes: bytes, pruned }
        })
      })
      this.lastUpload = { at: nowIso, ok: true, message: `Subido ${remoteName}` }
      return { backup: this.backups.getInternal(backup.id), remotePath, encryptedBytes: bytes, pruned }
    } catch (error) {
      const appError = toAppError(error)
      const kind = error instanceof CloudError ? error.kind : 'other'
      try {
        this.ctx.handle.transaction(() => {
          this.ctx.repos.backups.setCloudStatus(backup.id, 'error', { error: appError.message.slice(0, 300) })
          this.audit.log({
            userId,
            action: 'backup.cloud_failed',
            module: 'backups',
            entity: 'backups',
            entityId: backup.id,
            newData: { file: remoteName, kind },
            reason: appError.message.slice(0, 300)
          })
        })
      } catch {
        // Base cerrada (salida) o no disponible: el error se informa igual.
      }
      this.lastUpload = { at: this.ctx.clock.now().toISOString(), ok: false, message: appError.message }
      this.env.logger?.error(`Respaldo en la nube falló (${kind})`, appError.message)
      throw appError
    } finally {
      removeQuietly(encrypted)
      removeQuietly(`${encrypted}.partial`)
    }
  }

  /** Retención remota: conserva los N más recientes de esta carpeta; solo toca archivos con nombre de respaldo. */
  private async pruneRemote(client: WebDavClient, folder: URL, keep: number, userId: number | null): Promise<string[]> {
    if (keep <= 0) return []
    try {
      const listing = (await client.propfind(folder, 1)) ?? []
      const names = listing
        .filter((e) => !e.isCollection && CLOUD_FILE_PATTERN.test(e.name))
        .map((e) => e.name)
        .sort()
        .reverse()
      const removed: string[] = []
      for (const name of names.slice(keep)) {
        await client.delete(client.urlFor([REMOTE_ROOT, this.env.machineId, name]))
        removed.push(name)
      }
      return removed
    } catch (error) {
      // La subida ya quedó; la limpieza se reintenta en la siguiente.
      this.audit.log({
        userId,
        action: 'backup.cloud_prune_failed',
        module: 'backups',
        entity: 'cloud',
        reason: toAppError(error).message.slice(0, 300)
      })
      return []
    }
  }

  // ---------------------------------------------------------------------------
  // Descargar para restaurar

  async listRemote(actorId: number): Promise<CloudRemoteFile[]> {
    this.access.require(actorId, 'backups.restore')
    const config = this.requireConfig()
    try {
      const client = this.client(config)
      const folder = client.urlFor([REMOTE_ROOT, this.env.machineId], true)
      const listing = (await client.propfind(folder, 1)) ?? []
      return listing
        .filter((e) => !e.isCollection && CLOUD_FILE_PATTERN.test(e.name))
        .map((e) => ({ name: e.name, sizeBytes: e.sizeBytes, modifiedAt: e.modifiedAt }))
        .sort((a, b) => b.name.localeCompare(a.name))
    } catch (error) {
      throw toAppError(error)
    }
  }

  /**
   * Descarga, descifra (AES-256-GCM autenticado) y descomprime a `<carpeta de respaldos>/nube/`. El archivo
   * queda aprobado para este usuario: verificar y restaurar pasan por backups:inspect y backups:restore
   * (integridad, versión de esquema, respaldo `pre_restore` y confirmación).
   */
  async download(actorId: number, input: unknown): Promise<CloudDownloadResult> {
    const actor = this.access.require(actorId, 'backups.restore')
    const { name } = cloudDownloadSchema.parse(input)
    const config = this.requireConfig()
    const targetDir = join(this.backups.directory(), 'nube')
    mkdirSync(targetDir, { recursive: true })
    mkdirSync(this.env.workDir, { recursive: true })
    const encrypted = join(this.env.workDir, `${name}.${process.pid}.${Date.now()}.download`)
    const plainName = name.replace(/\.gz\.enc$/, '')
    let dest = join(targetDir, plainName)
    for (let n = 2; existsSync(dest); n++) dest = join(targetDir, plainName.replace(/\.sqlite$/, `-${n}.sqlite`))
    try {
      const client = this.client(config)
      await client.download(client.urlFor([REMOTE_ROOT, this.env.machineId, name]), encrypted, MAX_DOWNLOAD_BYTES)
      await decryptBackupFile(encrypted, dest, config.passphrase)
    } catch (error) {
      throw toAppError(error)
    } finally {
      removeQuietly(encrypted)
    }
    const approved = await this.backups.pickExternalFile(actor.userId, async () => dest)
    this.audit.log({
      userId: actor.userId,
      action: 'backup.cloud_downloaded',
      module: 'backups',
      entity: 'cloud',
      newData: { file: name, savedAs: basename(dest) }
    })
    return { filePath: approved ?? dest, fileName: basename(dest) }
  }

  // ---------------------------------------------------------------------------

  private snapshot(): CloudBackupStatus {
    const config = this.env.store.load()
    return {
      secureStorageAvailable: this.env.store.available(),
      configured: config !== null,
      url: config?.url ?? null,
      username: config?.username ?? null,
      hasPassword: Boolean(config?.password),
      hasPassphrase: Boolean(config?.passphrase),
      autoUpload: config?.autoUpload ?? false,
      remoteRetention: config?.remoteRetention ?? 30,
      allowPrivateNetwork: config?.allowPrivateNetwork ?? false,
      uploading: this.pending > 0,
      lastUpload: this.lastUpload
    }
  }

  private requireConfig(): CloudConfig {
    const config = this.env.store.load()
    if (!config) throw new AppError('CLOUD_FAILED', 'Configura primero el respaldo en la nube (URL, usuario, contraseña y frase de cifrado)')
    return config
  }

  private client(config: CloudConfig, signal?: AbortSignal): WebDavClient {
    return new WebDavClient({
      baseUrl: config.url,
      username: config.username,
      password: config.password,
      allowPrivateNetwork: config.allowPrivateNetwork,
      allowInsecureHttp: this.env.allowInsecureHttp,
      timeoutMs: this.env.timeoutMs,
      signal
    })
  }

  /** Crea `POS-Desktop/` y `POS-Desktop/<huella>/` con MKCOL si no existen. */
  private async ensureFolder(client: WebDavClient): Promise<URL> {
    await client.mkcol(client.urlFor([REMOTE_ROOT], true))
    const folder = client.urlFor([REMOTE_ROOT, this.env.machineId], true)
    await client.mkcol(folder)
    return folder
  }
}

/** Mensaje sin credenciales: los errores de red nunca incluyen la URL completa ni la cabecera. */
function sanitize(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sameOrigin(previousUrl: string, next: URL): boolean {
  try {
    return new URL(previousUrl).origin === next.origin
  } catch {
    return false
  }
}

export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error
  if (error instanceof CloudError || error instanceof BackupCryptoError) return new AppError('CLOUD_FAILED', error.message)
  return new AppError('CLOUD_FAILED', 'No se pudo completar el respaldo en la nube')
}

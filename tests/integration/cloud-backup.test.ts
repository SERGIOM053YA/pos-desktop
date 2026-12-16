import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IPC } from '@shared/ipc'
import type { Result } from '@shared/result'
import type { BackupDto, CloudBackupStatus, CloudDownloadResult, CloudRemoteFile, CloudUploadResult } from '@shared/types'
import { allHandlers } from '../../electron/ipc'
import { createInvoker, type IpcDeps, type Logger } from '../../electron/ipc/handler'
import { FixedClock } from '../../electron/lib/time'
import { decryptBackupFile, encryptBackupFile, ENC_MAGIC, HEADER_BYTES } from '../../electron/services/backup-crypto'
import { sha256File } from '../../electron/services/backup.service'
import { CloudConfigStore, safeStorageSecretStore, type SecretStore } from '../../electron/services/cloud-config'
import { runExitBackup } from '../../electron/services/exit-backup'
import { formatMachineId } from '../../electron/services/machine-id'
import { isRequestAllowed } from '../../electron/services/network-policy'
import { CloudError, isPrivateAddress, MAX_MULTISTATUS_ENTRIES, MAX_TEXT_BYTES, parseMultistatus, parseWebDavBase, WebDavClient, httpError, mapNetworkError, xmlText } from '../../electron/services/webdav-client'
import { SessionManager } from '../../electron/session'
import { selfSignedCert } from '../helpers/self-signed-cert'
import { makeTempDir, removeTempDir } from '../helpers/temp-dir'
import { createTestApp, SUPERADMIN, type TestApp, unitId } from '../helpers/test-app'

/**
 * Bloque 4C: respaldo cifrado en la nube contra un servidor WebDAV simulado local (node:http).
 * Cada prueba cierra servidor, conexiones y base en afterEach; removeTempDir falla si queda un
 * descriptor abierto (equivalente al EPERM de Windows NTFS).
 */
const MACHINE = formatMachineId('win:cccccccc-dddd-4eee-8fff-000000000000')
const PASSPHRASE = 'frase muy secreta de la tienda'
const APP_PASSWORD = 'AppPass-xyz-123'
const SQLITE_MAGIC = Buffer.from('SQLite format 3\u0000', 'ascii')

/** Almacén de secretos de prueba: AES-GCM con llave en memoria (como DPAPI, nada en texto plano). */
function memorySecretStore(available = true): SecretStore {
  const key = randomBytes(32)
  return {
    isAvailable: () => available,
    encrypt: (plain) => {
      const iv = randomBytes(12)
      const c = createCipheriv('aes-256-gcm', key, iv)
      const body = Buffer.concat([c.update(plain, 'utf8'), c.final()])
      return Buffer.concat([iv, c.getAuthTag(), body])
    },
    decrypt: (data) => {
      const d = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
      d.setAuthTag(data.subarray(12, 28))
      return Buffer.concat([d.update(data.subarray(28)), d.final()]).toString('utf8')
    }
  }
}

type Mode = 'ok' | '401' | '403' | '507' | 'hang' | 'redirect'

/** Servidor WebDAV mínimo en memoria: PROPFIND, MKCOL, PUT, GET, DELETE. */
class MockDav {
  server!: Server
  files = new Map<string, Buffer>()
  collections = new Set<string>(['/remote.php/dav/files/tienda/'])
  requests: Array<{ method: string; url: string; auth: string | undefined }> = []
  mode: Mode = 'ok'
  modeFor: Partial<Record<string, Mode>> = {}
  redirectTo = ''
  expectSeen = 0
  ignoreExpect = false

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => void this.handle(req, res))
    // Como Apache/Nextcloud: ante «Expect: 100-continue» decide con los encabezados. Si va a rechazar,
    // responde sin pedir el cuerpo; si no, envía 100 Continue (o, con ignoreExpect, nunca lo envía).
    this.server.on('checkContinue', (req, res) => {
      this.expectSeen++
      const mode = this.modeFor[req.method ?? ''] ?? this.mode
      if (mode === 'ok' && !this.ignoreExpect) res.writeContinue()
      void this.handle(req, res)
    })
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r))
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/remote.php/dav/files/tienda/`
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise<void>((r) => this.server.close(() => r()))
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? ''
    const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)
    this.requests.push({ method, url: path, auth: req.headers.authorization })
    const mode = this.modeFor[method] ?? this.mode
    if (mode === 'hang') return // nunca responde
    // Como Nextcloud real: los errores se responden SIN leer el cuerpo y se cierra la conexión.
    if (mode === 'redirect') {
      res.writeHead(302, { Location: this.redirectTo, Connection: 'close' }).end()
      return
    }
    if (mode !== 'ok') {
      res.writeHead(Number(mode), { Connection: 'close' }).end()
      return
    }
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = Buffer.concat(chunks)
    const expected = `Basic ${Buffer.from(`tienda:${APP_PASSWORD}`).toString('base64')}`
    if (req.headers.authorization !== expected) {
      res.writeHead(401).end()
      return
    }
    switch (method) {
      case 'MKCOL': {
        if (this.collections.has(path)) return void res.writeHead(405).end()
        const parent = path.replace(/[^/]+\/$/, '')
        if (!this.collections.has(parent)) return void res.writeHead(409).end()
        this.collections.add(path)
        return void res.writeHead(201).end()
      }
      case 'PUT': {
        const parent = path.replace(/[^/]+$/, '')
        if (!this.collections.has(parent)) return void res.writeHead(409).end()
        this.files.set(path, body)
        return void res.writeHead(201).end()
      }
      case 'GET': {
        const file = this.files.get(path)
        if (!file) return void res.writeHead(404).end()
        return void res.writeHead(200, { 'Content-Length': file.length }).end(file)
      }
      case 'DELETE':
        this.files.delete(path)
        return void res.writeHead(204).end()
      case 'PROPFIND': {
        const entries: string[] = []
        const entry = (href: string, size: number | null, collection: boolean) =>
          `<d:response><d:href>${encodeURI(href)}</d:href><d:propstat><d:prop>${collection ? '<d:resourcetype><d:collection/></d:resourcetype>' : '<d:resourcetype/>'}${
            size === null ? '' : `<d:getcontentlength>${size}</d:getcontentlength>`
          }<d:getlastmodified>Wed, 16 Dec 2026 12:00:00 GMT</d:getlastmodified></d:prop></d:propstat></d:response>`
        if (this.collections.has(path)) {
          entries.push(entry(path, null, true))
          if (req.headers.depth === '1') {
            for (const [p, b] of this.files) if (p.startsWith(path) && !p.slice(path.length).includes('/')) entries.push(entry(p, b.length, false))
          }
        } else if (this.files.has(path)) {
          entries.push(entry(path, this.files.get(path)!.length, false))
        } else {
          return void res.writeHead(404).end()
        }
        return void res.writeHead(207, { 'Content-Type': 'application/xml' }).end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${entries.join('')}</d:multistatus>`)
      }
      default:
        res.writeHead(405).end()
    }
  }

  remoteFiles(): string[] {
    return [...this.files.keys()].filter((p) => p.endsWith('.gz.enc'))
  }
}

let dir: string
let dav: MockDav
let extraServers: MockDav[] = []
let app: TestApp | null = null
let baseUrl: string

beforeEach(async () => {
  dir = makeTempDir('pos-cloud-')
  dav = new MockDav()
  baseUrl = await dav.start()
})
afterEach(async () => {
  app?.close()
  app = null
  await dav.stop()
  for (const s of extraServers) await s.stop()
  extraServers = []
  removeTempDir(dir)
})

async function boot(options: { allowInsecureHttp?: boolean; timeoutMs?: number; secrets?: SecretStore; uploadDeadlineMs?: number } = {}) {
  const logs: string[] = []
  const logger: Logger = { info: (m) => logs.push(m), error: (m, e) => logs.push(`${m} ${e instanceof Error ? e.message : String(e ?? '')}`) }
  app = await createTestApp(
    {
      cloud: {
        store: new CloudConfigStore(join(dir, 'cloud-backup.bin'), options.secrets ?? memorySecretStore()),
        workDir: join(dir, 'cloud-work'),
        machineId: MACHINE,
        logger,
        allowInsecureHttp: options.allowInsecureHttp ?? true,
        timeoutMs: options.timeoutMs ?? 2000,
        uploadDeadlineMs: options.uploadDeadlineMs,
        kdfLog2N: 14
      }
    },
    new FixedClock('2026-12-09T18:00:00.000Z')
  )
  app.services.settings.update(app.superadminId, { 'backups.directory': join(dir, 'respaldos') })
  const session = new SessionManager(app.clock, () => 480)
  const deps: IpcDeps = { services: app.services, session, logger }
  const invoke = createInvoker(deps)
  const handlers = new Map(allHandlers(deps).map((d) => [d.channel, invoke(d)]))
  const call = async <T = unknown>(channel: string, input?: unknown) => (await handlers.get(channel)!(input)) as Result<T>
  const ok = async <T = unknown>(channel: string, input?: unknown): Promise<T> => {
    const r = await call<T>(channel, input)
    if (!r.ok) throw new Error(`${channel}: ${r.code} ${r.message}`)
    return r.data
  }
  await ok(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
  return { app, call, ok, logs }
}

const config = (over: Record<string, unknown> = {}) => ({
  url: baseUrl,
  username: 'tienda',
  password: APP_PASSWORD,
  passphrase: PASSPHRASE,
  autoUpload: false,
  remoteRetention: 30,
  allowPrivateNetwork: true,
  ...over
})

const until = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('tiempo agotado esperando la condición')
    await new Promise((r) => setTimeout(r, 20))
  }
}

describe('cifrado AES-256-GCM del respaldo (backup-crypto.ts)', () => {
  const plainFile = () => {
    const file = join(dir, 'base.sqlite')
    writeFileSync(file, Buffer.concat([SQLITE_MAGIC, Buffer.alloc(200_000, 7), randomBytes(5000)]))
    return file
  }

  it('comprime, cifra con sal e IV aleatorios por archivo y descifra idéntico', async () => {
    const file = plainFile()
    const a = join(dir, 'a.enc')
    const b = join(dir, 'b.enc')
    await encryptBackupFile(file, a, PASSPHRASE, 14)
    await encryptBackupFile(file, b, PASSPHRASE, 14)
    const encA = readFileSync(a)
    const encB = readFileSync(b)
    expect(encA.subarray(0, 8).equals(ENC_MAGIC)).toBe(true)
    expect(encA.length).toBeLessThan(readFileSync(file).length / 5) // comprimido
    expect(encA.includes(SQLITE_MAGIC)).toBe(false)
    // Misma frase y mismo archivo: sal, IV y contenido distintos (nunca se reutiliza IV con la misma llave).
    expect(encA.subarray(13, 29).equals(encB.subarray(13, 29))).toBe(false) // sal (16 bytes)
    expect(encA.subarray(29, 41).equals(encB.subarray(29, 41))).toBe(false) // IV (12 bytes)
    expect(HEADER_BYTES).toBe(41)
    expect(encA.equals(encB)).toBe(false)
    const out = join(dir, 'out.sqlite')
    await decryptBackupFile(a, out, PASSPHRASE)
    expect(readFileSync(out).equals(readFileSync(file))).toBe(true)
  })

  it('MUTACIÓN: un byte alterado en cabecera, sal, IV, contenido o authTag hace fallar el descifrado y no deja archivo', async () => {
    const file = plainFile()
    const enc = join(dir, 'x.enc')
    await encryptBackupFile(file, enc, PASSPHRASE, 14)
    const original = readFileSync(enc)
    const positions = [8, 11, 13, 20, 29, 40, HEADER_BYTES, HEADER_BYTES + 100, Math.floor(original.length / 2), original.length - 17, original.length - 16, original.length - 1]
    for (const pos of positions) {
      const copy = Buffer.from(original)
      copy[pos] = copy[pos]! ^ 0x01
      const tampered = join(dir, `t${pos}.enc`)
      writeFileSync(tampered, copy)
      const out = join(dir, `t${pos}.sqlite`)
      await expect(decryptBackupFile(tampered, out, PASSPHRASE), `byte ${pos}`).rejects.toThrow()
      expect(existsSync(out)).toBe(false)
      expect(existsSync(`${out}.partial`)).toBe(false)
    }
    await expect(decryptBackupFile(enc, join(dir, 'w.sqlite'), 'otra frase equivocada')).rejects.toThrow('frase de cifrado no coincide')
    writeFileSync(join(dir, 'corto.enc'), original.subarray(0, 30))
    await expect(decryptBackupFile(join(dir, 'corto.enc'), join(dir, 'c.sqlite'), PASSPHRASE)).rejects.toThrow('no es un respaldo cifrado')
    writeFileSync(join(dir, 'vacio.enc'), Buffer.concat([original.subarray(0, HEADER_BYTES), original.subarray(-16)]))
    await expect(decryptBackupFile(join(dir, 'vacio.enc'), join(dir, 'v.sqlite'), PASSPHRASE)).rejects.toThrow('vacío')
    const bomb = join(dir, 'bomba.sqlite')
    await expect(decryptBackupFile(enc, bomb, PASSPHRASE, 1000)).rejects.toThrow('excede')
    expect(existsSync(bomb)).toBe(false)
    await expect(encryptBackupFile(file, join(dir, 'z.enc'), '')).rejects.toThrow('frase')
  })
})

describe('configuración y credenciales', () => {
  it('se guardan cifradas (nunca en texto plano, ni en app_settings, ni en auditoría, ni de regreso a la interfaz)', async () => {
    const { ok, app: a } = await boot()
    const status = await ok<CloudBackupStatus>(IPC.cloud.configure, config())
    expect(status).toMatchObject({ configured: true, hasPassword: true, hasPassphrase: true, username: 'tienda', secureStorageAvailable: true })
    expect(JSON.stringify(status)).not.toContain(APP_PASSWORD)
    expect(JSON.stringify(status)).not.toContain(PASSPHRASE)
    const onDisk = readFileSync(join(dir, 'cloud-backup.bin'))
    for (const secret of [APP_PASSWORD, PASSPHRASE, 'tienda', '127.0.0.1']) expect(onDisk.includes(Buffer.from(secret))).toBe(false)
    const dump = JSON.stringify(a.handle.sqlite.prepare('SELECT * FROM app_settings').all()) + JSON.stringify(a.handle.sqlite.prepare('SELECT * FROM audit_logs').all())
    expect(dump).not.toContain(APP_PASSWORD)
    expect(dump).not.toContain(PASSPHRASE)
    expect(dump).toContain('backup.cloud_configured')

    // Editar sin reenviar contraseña ni frase las conserva.
    const edited = await ok<CloudBackupStatus>(IPC.cloud.configure, config({ password: '', passphrase: '', autoUpload: true }))
    expect(edited).toMatchObject({ autoUpload: true, hasPassword: true, hasPassphrase: true })
    expect(await ok(IPC.cloud.test)).toMatchObject({ ok: true })

    expect(await ok<CloudBackupStatus>(IPC.cloud.clear)).toMatchObject({ configured: false })
    expect(existsSync(join(dir, 'cloud-backup.bin'))).toBe(false)
  })

  it('sin almacén seguro del sistema no se guarda nada; URL HTTP, con credenciales o privada se rechazan', async () => {
    const insecure = await boot({ secrets: memorySecretStore(false) })
    expect(await insecure.call(IPC.cloud.configure, config())).toMatchObject({ ok: false, code: 'CLOUD_FAILED' })
    expect(existsSync(join(dir, 'cloud-backup.bin'))).toBe(false)
    insecure.app.close()
    app = null

    const strict = await boot({ allowInsecureHttp: false })
    expect(await strict.call(IPC.cloud.configure, config())).toMatchObject({ ok: false, code: 'VALIDATION', message: expect.stringContaining('https') })
    expect(await strict.call(IPC.cloud.configure, config({ url: 'https://usuario:clave@nube.ejemplo.mx/dav/' }))).toMatchObject({ ok: false, code: 'VALIDATION' })
    expect(await strict.call(IPC.cloud.configure, config({ url: 'https://10.0.0.5/dav/', allowPrivateNetwork: false }))).toMatchObject({
      ok: false,
      message: expect.stringContaining('red privada')
    })
    expect(await strict.call(IPC.cloud.configure, config({ url: 'https://[::1]/dav/', allowPrivateNetwork: false }))).toMatchObject({ ok: false })
    expect(await strict.call(IPC.cloud.configure, config({ url: 'https://nube.ejemplo.mx/dav/', passphrase: 'corta' }))).toMatchObject({ ok: false, code: 'VALIDATION' })
    expect(await strict.call(IPC.cloud.configure, config({ url: 'https://nube.ejemplo.mx/dav/', password: '' }))).toMatchObject({ ok: false, code: 'VALIDATION' })
    expect(await strict.ok(IPC.cloud.configure, config({ url: 'https://nube.ejemplo.mx/remote.php/dav/files/tienda' }))).toMatchObject({
      url: 'https://nube.ejemplo.mx/remote.php/dav/files/tienda/'
    })
    expect(strict.app.services.cloud.allowedOrigin()).toBe('https://nube.ejemplo.mx')
  })

  it('un vendedor no ve ni cambia la nube; un administrador sube pero no configura', async () => {
    const { app: a } = await boot()
    const sellerId = await a.createUser('seller')
    const adminId = await a.createUser('admin')
    expect(() => a.services.cloud.status(sellerId)).toThrow(/permiso/)
    expect(() => a.services.cloud.configure(adminId, config())).toThrow(/permiso/)
    expect(a.services.cloud.status(adminId).configured).toBe(false)
    await expect(a.services.cloud.upload(adminId, {})).rejects.toThrow('Configura primero')
  })
})

describe('subida WebDAV', () => {
  it('MKCOL + PUT + verificación: el archivo viaja comprimido y cifrado; el historial queda «En la nube»', async () => {
    const { ok, app: a } = await boot()
    await ok(IPC.cloud.configure, config())
    const result = await ok<CloudUploadResult>(IPC.cloud.upload)
    expect(result.backup).toMatchObject({ trigger: 'manual', cloudStatus: 'uploaded' })
    const methods = dav.requests.map((r) => r.method)
    expect(methods).toEqual(['MKCOL', 'MKCOL', 'PUT', 'PROPFIND', 'PROPFIND'])
    expect(dav.collections.has(`/remote.php/dav/files/tienda/POS-Desktop/${MACHINE}/`)).toBe(true)
    const [remotePath] = dav.remoteFiles()
    expect(remotePath).toBe(`/remote.php/dav/files/tienda/POS-Desktop/${MACHINE}/${result.backup.fileName}.gz.enc`)
    const remote = dav.files.get(remotePath!)!
    expect(remote.length).toBe(result.encryptedBytes)
    expect(remote.includes(SQLITE_MAGIC)).toBe(false)
    expect(() => gunzipSync(remote)).toThrow()
    // Con la frase correcta se recupera exactamente el respaldo verificado.
    writeFileSync(join(dir, 'remoto.enc'), remote)
    await decryptBackupFile(join(dir, 'remoto.enc'), join(dir, 'remoto.sqlite'), PASSPHRASE)
    expect(await sha256File(join(dir, 'remoto.sqlite'))).toBe(result.backup.sha256)
    // Credenciales solo en la cabecera Authorization, nunca en la URL.
    expect(dav.requests.every((r) => !r.url.includes(APP_PASSWORD) && r.auth?.startsWith('Basic '))).toBe(true)
    const list = await ok<BackupDto[]>(IPC.backups.list)
    expect(list[0]).toMatchObject({ cloudStatus: 'uploaded', cloudError: null })
    const audit = JSON.stringify(a.handle.sqlite.prepare("SELECT new_data FROM audit_logs WHERE action = 'backup.cloud_uploaded'").all())
    expect(audit).toContain(result.backup.fileName)
    expect(audit).not.toContain(APP_PASSWORD)
    expect(readdirSync(join(dir, 'cloud-work'))).toEqual([])
  })

  it('401, 403 y 507 (cuota de 5 GB llena) dan mensajes claros y marcan Error sin perder el respaldo local', async () => {
    const { ok, call } = await boot()
    await ok(IPC.cloud.configure, config())
    for (const [mode, text] of [
      ['401', 'usuario o la contraseña'],
      ['403', 'permiso'],
      ['507', 'espacio en la nube está lleno']
    ] as const) {
      dav.mode = mode
      const r = await call(IPC.cloud.upload)
      expect(r).toMatchObject({ ok: false, code: 'CLOUD_FAILED', message: expect.stringContaining(text) })
    }
    dav.mode = 'ok'
    dav.modeFor = { PUT: '507' }
    expect(await call(IPC.cloud.upload)).toMatchObject({ ok: false, message: expect.stringContaining('(507)') })
    const list = await ok<BackupDto[]>(IPC.backups.list)
    expect(list).toHaveLength(4)
    expect(list.every((b) => b.exists && b.cloudStatus === 'error' && b.cloudError)).toBe(true)
    expect((await ok<CloudBackupStatus>(IPC.cloud.status)).lastUpload).toMatchObject({ ok: false })
  })

  it('timeout o sin internet: error claro y la caja sigue cobrando (Offline-First)', async () => {
    const { ok, call, app: a } = await boot({ timeoutMs: 300 })
    await ok(IPC.cloud.configure, config({ autoUpload: true }))
    const product = await ok<{ id: number }>(IPC.products.create, { name: 'Pan', unitId: unitId(a, 'pza'), salePrice: 500 })
    await ok(IPC.inventory.receive, { items: [{ productId: product.id, qty: 10, unitCost: 100 }] })
    await ok(IPC.cash.open, { openingAmount: 1000 })

    dav.mode = 'hang'
    const started = Date.now()
    // Cierre de caja con subida automática: responde sin esperar a la red.
    const closed = await ok<{ register: { status: string } }>(IPC.cash.close, { countedCash: 1000 })
    expect(closed.register.status).toBe('closed')
    expect(Date.now() - started).toBeLessThan(250)
    await ok(IPC.cash.open, { openingAmount: 1000 })
    await ok(IPC.sales.complete, { lines: [{ productId: product.id, qty: 1 }], payments: { cashReceived: 500, transfers: [] } })
    await until(() => (a.handle.sqlite.prepare("SELECT count(*) AS n FROM backups WHERE cloud_status = 'error'").get() as { n: number }).n === 1)
    const failed = (await ok<BackupDto[]>(IPC.backups.list)).find((b) => b.trigger === 'cash_close')!
    expect(failed.cloudError).toContain('no respondió')

    // Sin red: el servidor ya no existe.
    await dav.stop()
    const offline = await call(IPC.cloud.upload)
    expect(offline).toMatchObject({ ok: false, code: 'CLOUD_FAILED', message: expect.stringContaining('Sin conexión') })
    await ok(IPC.sales.complete, { lines: [{ productId: product.id, qty: 1 }], payments: { cashReceived: 500, transfers: [] } })
    dav = new MockDav()
    await dav.start()
  })

  it('una redirección (p. ej. a otro dominio) se rechaza y nunca se sigue', async () => {
    const other = new MockDav()
    extraServers.push(other)
    const otherUrl = await other.start()
    const { ok, call } = await boot()
    await ok(IPC.cloud.configure, config())
    dav.mode = 'redirect'
    dav.redirectTo = otherUrl
    expect(await call(IPC.cloud.upload)).toMatchObject({ ok: false, message: expect.stringContaining('redirección') })
    expect(await call(IPC.cloud.test)).toMatchObject({ ok: false, message: expect.stringContaining('redirección') })
    expect(other.requests).toEqual([])
  })

  it('subida automática tras respaldo manual y retención remota (solo borra respaldos propios)', async () => {
    const { ok, app: a } = await boot()
    await ok(IPC.cloud.configure, config({ autoUpload: true, remoteRetention: 2 }))
    dav.collections.add(`/remote.php/dav/files/tienda/POS-Desktop/`)
    dav.collections.add(`/remote.php/dav/files/tienda/POS-Desktop/${MACHINE}/`)
    const foreign = `/remote.php/dav/files/tienda/POS-Desktop/${MACHINE}/notas.txt`
    dav.files.set(foreign, Buffer.from('no tocar'))
    for (let i = 0; i < 3; i++) {
      a.clock.advanceMinutes(1)
      await ok(IPC.backups.create)
      await until(() => !a.services.cloud.status(a.superadminId).uploading)
    }
    const names = dav.remoteFiles().map((p) => p.split('/').pop()).sort()
    expect(names).toHaveLength(2)
    expect(names[0]).toContain('180200')
    expect(dav.files.has(foreign)).toBe(true)
    const remote = await ok<CloudRemoteFile[]>(IPC.cloud.listRemote)
    expect(remote.map((r) => r.name)).toEqual([...names].reverse())
    expect(JSON.stringify(a.handle.sqlite.prepare("SELECT new_data FROM audit_logs WHERE action = 'backup.cloud_uploaded'").all())).toContain('pruned')
  })

  it('descargar → descifrar → verificar por el flujo normal de restauración; un archivo remoto alterado se rechaza', async () => {
    const { ok, call } = await boot()
    await ok(IPC.cloud.configure, config())
    const uploaded = await ok<CloudUploadResult>(IPC.cloud.upload)
    const name = `${uploaded.backup.fileName}.gz.enc`
    const downloaded = await ok<CloudDownloadResult>(IPC.cloud.download, { name })
    expect(downloaded.filePath).toBe(join(dir, 'respaldos', 'nube', uploaded.backup.fileName))
    expect(await sha256File(downloaded.filePath)).toBe(uploaded.backup.sha256)
    // El archivo quedó aprobado: backups:inspect lo acepta como archivo externo (mismas validaciones).
    expect(await ok(IPC.backups.inspect, { filePath: downloaded.filePath })).toMatchObject({ integrityOk: true, isPosDatabase: true, restorable: true })

    // Alterar 1 byte en el servidor: GCM lo detecta y no queda archivo descifrado.
    const remotePath = dav.remoteFiles()[0]!
    const bytes = Buffer.from(dav.files.get(remotePath)!)
    bytes[bytes.length - 40] = bytes[bytes.length - 40]! ^ 0xff
    dav.files.set(remotePath, bytes)
    const before = readdirSync(join(dir, 'respaldos', 'nube'))
    expect(await call(IPC.cloud.download, { name })).toMatchObject({ ok: false, code: 'CLOUD_FAILED', message: expect.stringContaining('alterado') })
    expect(readdirSync(join(dir, 'respaldos', 'nube'))).toEqual(before)
    // Nombres con rutas o ajenos al patrón se rechazan antes de tocar la red.
    for (const bad of ['../pos_database.sqlite.gz.enc', 'notas.txt', 'pos-respaldo-20261209-180000-manual.sqlite.gz.enc/../x']) {
      expect(await call(IPC.cloud.download, { name: bad })).toMatchObject({ ok: false, code: 'VALIDATION' })
    }
  })

  it('al salir, una subida colgada no cuelga el cierre: se cancela dentro del límite de tiempo', async () => {
    const { ok, app: a, logs } = await boot({ timeoutMs: 10_000 })
    await ok(IPC.cloud.configure, config({ autoUpload: true }))
    dav.modeFor = { PUT: 'hang' }
    const started = Date.now()
    const outcome = await runExitBackup(a.services.backups, a.superadminId, 1500, { info: (m) => logs.push(m), error: (m) => logs.push(m) }, (backup, signal) =>
      a.services.cloud.uploadOnExit(backup, a.superadminId, signal)
    )
    expect(outcome).toBe('ok')
    expect(Date.now() - started).toBeLessThan(4000)
    expect(logs.join('\n')).toContain('se agotó el tiempo')
    await until(() => !a.services.cloud.status(a.superadminId).uploading)
    // Sin subida automática no se intenta nada.
    await ok(IPC.cloud.configure, config({ autoUpload: false }))
    const backup = a.services.backups.getInternal(1)
    expect(await a.services.cloud.uploadOnExit(backup, null)).toBe('skipped')
  })
})

describe('red: lista blanca y SSRF', () => {
  it('isRequestAllowed: solo el origen HTTPS exacto del WebDAV y solo para el Main Process', () => {
    const opts = { isDev: false, cloudOrigin: 'https://nube.ejemplo.mx' }
    expect(isRequestAllowed({ url: 'https://nube.ejemplo.mx/remote.php/dav/x' }, opts)).toBe(true)
    expect(isRequestAllowed({ url: 'https://nube.ejemplo.mx/x', webContentsId: 1 }, opts)).toBe(false)
    expect(isRequestAllowed({ url: 'http://nube.ejemplo.mx/x' }, opts)).toBe(false)
    expect(isRequestAllowed({ url: 'https://nube.ejemplo.mx:8443/x' }, opts)).toBe(false)
    expect(isRequestAllowed({ url: 'https://nube.ejemplo.mx.evil.com/x' }, opts)).toBe(false)
    expect(isRequestAllowed({ url: 'https://evil.com/?https://nube.ejemplo.mx' }, opts)).toBe(false)
    expect(isRequestAllowed({ url: 'https://user:p@nube.ejemplo.mx/x' }, opts)).toBe(false)
    expect(isRequestAllowed({ url: 'no es url' }, opts)).toBe(false)
    expect(isRequestAllowed({ url: 'https://nube.ejemplo.mx/x' }, { isDev: false, cloudOrigin: null })).toBe(false)
    expect(isRequestAllowed({ url: 'file:///C:/x' }, { isDev: false, cloudOrigin: null })).toBe(true)
    expect(isRequestAllowed({ url: 'http://localhost:5173/' }, { isDev: true, cloudOrigin: null })).toBe(true)
    expect(isRequestAllowed({ url: 'http://localhost:5173/' }, { isDev: false, cloudOrigin: null })).toBe(false)
  })

  it('direcciones privadas, loopback y enlace local se bloquean salvo permiso explícito (también vía DNS)', async () => {
    for (const ip of [
      '10.1.2.3', '127.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.10', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
      '192.0.2.1', '198.51.100.7', '203.0.113.9', '198.18.0.1', '192.88.99.1', '240.0.0.1', '255.255.255.255',
      '::1', '::', 'fc00::1', 'fe80::1', 'ff02::1', 'fec0::1', '100::1', '2001:db8::1',
      // IPv4 incrustada en IPv6 (R1-04): mapeada (texto y hex), compatible, NAT64, 6to4 y Teredo.
      '::ffff:10.0.0.1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:8.8.8.8', '::7f00:1', '::127.0.0.1', '64:ff9b::7f00:1', '64:ff9b:1::1', '2002:7f00:1::1', '2001:0:4136:e378::1',
      'no-ip', '', '1.2.3', '::g'
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true)
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '198.51.101.1', '223.255.255.254', '2606:4700::1111', '2a00:1450:4001::200e']) {
      expect(isPrivateAddress(ip), ip).toBe(false)
    }
    expect(() => new WebDavClient({ baseUrl: 'https://192.168.0.10/dav/', username: 'u', password: 'p', allowPrivateNetwork: false })).toThrow(CloudError)
    expect(() => new WebDavClient({ baseUrl: 'https://192.168.0.10/dav/', username: 'u', password: 'p', allowPrivateNetwork: true })).not.toThrow()
    // «localhost» pasa la validación de la URL, pero la resolución DNS (127.0.0.1) se bloquea al conectar.
    const port = new URL(baseUrl).port
    const client = new WebDavClient({ baseUrl: `http://localhost:${port}/remote.php/dav/files/tienda/`, username: 'tienda', password: APP_PASSWORD, allowPrivateNetwork: false, allowInsecureHttp: true })
    await expect(client.propfind(client.base, 0)).rejects.toMatchObject({ kind: 'blocked_address' })
    expect(dav.requests).toEqual([])
  })

  it('URL base, rutas remotas y respuestas Multi-Status', () => {
    expect(parseWebDavBase('https://n.mx/dav').href).toBe('https://n.mx/dav/')
    for (const bad of ['ftp://n.mx/', 'https://n.mx/?a=1', 'https://n.mx/#x', 'nada', 'http://n.mx/']) expect(() => parseWebDavBase(bad), bad).toThrow(CloudError)
    expect(parseWebDavBase('http://n.mx/', true).protocol).toBe('http:')
    const client = new WebDavClient({ baseUrl: 'https://n.mx/dav/', username: 'u', password: 'p', allowPrivateNetwork: false })
    expect(client.urlFor(['POS-Desktop', 'a b.enc']).href).toBe('https://n.mx/dav/POS-Desktop/a%20b.enc')
    expect(client.urlFor(['x'], true).href).toBe('https://n.mx/dav/x/')
    for (const bad of [['..'], ['.'], ['a/b'], ['a\\b'], [''], ['a\u0000']]) expect(() => client.urlFor(bad)).toThrow(CloudError)
    const xml = `<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/POS-Desktop/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
      <response xmlns="DAV:"><href>/dav/POS-Desktop/pos-respaldo-20261209-180000-manual.sqlite.gz.enc</href><propstat><prop><getcontentlength>123</getcontentlength><getlastmodified>Wed, 09 Dec 2026 18:00:00 GMT</getlastmodified></prop></propstat></response>
      <d:response><d:href>%E0%A4%A</d:href></d:response></D:multistatus>`
    expect(parseMultistatus(xml)).toEqual([
      { name: 'POS-Desktop', href: '/dav/POS-Desktop/', isCollection: true, sizeBytes: null, modifiedAt: null },
      {
        name: 'pos-respaldo-20261209-180000-manual.sqlite.gz.enc',
        href: '/dav/POS-Desktop/pos-respaldo-20261209-180000-manual.sqlite.gz.enc',
        isCollection: false,
        sizeBytes: 123,
        modifiedAt: '2026-12-09T18:00:00.000Z'
      }
    ])
    expect(httpError(413).kind).toBe('quota')
    expect(httpError(404).kind).toBe('not_found')
    expect(httpError(409).kind).toBe('conflict')
    expect(httpError(500).message).toContain('500')
    expect(mapNetworkError(Object.assign(new Error('x'), { code: 'CERT_HAS_EXPIRED' })).kind).toBe('tls')
    expect(mapNetworkError(Object.assign(new Error('x'), { code: 'ETIMEDOUT' })).kind).toBe('timeout')
    expect(mapNetworkError(Object.assign(new Error('x'), { name: 'AbortError' })).kind).toBe('timeout')
    expect(mapNetworkError('raro').kind).toBe('network')
  })

  it('safeStorageSecretStore delega en safeStorage y no cifra si no está disponible', () => {
    const fake = { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from([...s].reverse().join('')), decryptString: (b: Buffer) => [...b.toString()].reverse().join('') }
    const store = safeStorageSecretStore(fake)
    expect(store.isAvailable()).toBe(true)
    expect(store.decrypt(store.encrypt('hola'))).toBe('hola')
    const none = safeStorageSecretStore(null)
    expect(none.isAvailable()).toBe(false)
    expect(() => none.encrypt('x')).toThrow()
    expect(() => none.decrypt(Buffer.from('x'))).toThrow()
    const throwing = safeStorageSecretStore({ ...fake, isEncryptionAvailable: () => { throw new Error('x') } })
    expect(throwing.isAvailable()).toBe(false)
    // Archivo de otro usuario/equipo o dañado: se trata como sin configurar.
    writeFileSync(join(dir, 'roto.bin'), 'basura')
    expect(new CloudConfigStore(join(dir, 'roto.bin'), store).load()).toBeNull()
    writeFileSync(join(dir, 'otro.bin'), store.encrypt('POSCLOUD1:{"url":1}'))
    expect(new CloudConfigStore(join(dir, 'otro.bin'), store).load()).toBeNull()
    writeFileSync(join(dir, 'sinmagia.bin'), store.encrypt('{}'))
    expect(new CloudConfigStore(join(dir, 'sinmagia.bin'), store).load()).toBeNull()
    expect(createHash('sha256').update('x').digest('hex')).toHaveLength(64)
  })
})

describe('Ronda 2 (R1-03, R1-05, R1-08, R1-09)', () => {
  /** Descriptores del proceso que apuntan a `file` (Linux). En Windows basta con que se pueda borrar. */
  const openHandles = (file: string) => {
    if (!existsSync('/proc/self/fd')) return 0
    let n = 0
    for (const fd of readdirSync('/proc/self/fd')) {
      try {
        if (readlinkSync(`/proc/self/fd/${fd}`) === file) n++
      } catch {
        // descriptor cerrado mientras se listaba
      }
    }
    return n
  }

  it('si el servidor rechaza un PUT grande sin leerlo (401/403/507), el archivo queda cerrado al terminar', async () => {
    const file = join(dir, 'grande.bin')
    writeFileSync(file, randomBytes(8 * 1024 * 1024))
    const client = new WebDavClient({ baseUrl, username: 'tienda', password: APP_PASSWORD, allowPrivateNetwork: true, allowInsecureHttp: true, timeoutMs: 5000 })
    for (const [mode, kind] of [
      ['401', 'unauthorized'],
      ['403', 'forbidden'],
      ['507', 'quota']
    ] as const) {
      dav.mode = mode
      await expect(client.put(client.urlFor(['x.enc']), file, 8 * 1024 * 1024)).rejects.toMatchObject({ kind })
      expect(openHandles(file), mode).toBe(0)
    }
    dav.mode = 'redirect'
    dav.redirectTo = 'https://otro.ejemplo/'
    await expect(client.put(client.urlFor(['x.enc']), file, 8 * 1024 * 1024)).rejects.toMatchObject({ kind: 'redirect' })
    expect(openHandles(file)).toBe(0)
    // Sin servidor: error de red y también cerrado.
    await dav.stop()
    await expect(client.put(client.urlFor(['x.enc']), file, 8 * 1024 * 1024)).rejects.toMatchObject({ kind: 'network' })
    expect(openHandles(file)).toBe(0)
    rmSync(file) // en Windows fallaría con EPERM/EBUSY si quedara abierto
    dav = new MockDav()
    baseUrl = await dav.start()
  })

  it('HTTPS con certificado autofirmado: error «tls» y no se envía nada (la verificación TLS nunca se desactiva)', async () => {
    const { key, cert } = selfSignedCert('localhost')
    const seen: string[] = []
    const server = https.createServer({ key, cert }, (req, res) => {
      seen.push(`${req.method} ${req.url}`)
      res.writeHead(207).end('<d:multistatus xmlns:d="DAV:"/>')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    try {
      const port = (server.address() as AddressInfo).port
      const client = new WebDavClient({ baseUrl: `https://127.0.0.1:${port}/dav/`, username: 'tienda', password: APP_PASSWORD, allowPrivateNetwork: true, timeoutMs: 3000 })
      await expect(client.propfind(client.base, 0)).rejects.toMatchObject({ kind: 'tls', message: expect.stringContaining('certificado') })
      const file = join(dir, 'p.bin')
      writeFileSync(file, randomBytes(1024))
      await expect(client.put(client.urlFor(['p.enc']), file, 1024)).rejects.toMatchObject({ kind: 'tls' })
      expect(openHandles(file)).toBe(0)
      expect(seen).toEqual([])
    } finally {
      server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('un respaldo local alterado después de crearse no se sube (SHA-256 contra el historial)', async () => {
    const { ok, call } = await boot()
    await ok(IPC.cloud.configure, config())
    const backup = await ok<BackupDto>(IPC.backups.create)
    const bytes = readFileSync(backup.filePath)
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff
    writeFileSync(backup.filePath, bytes)
    dav.requests = []
    expect(await call(IPC.cloud.upload, { backupId: backup.id })).toMatchObject({ ok: false, code: 'CLOUD_FAILED', message: expect.stringContaining('SHA-256') })
    expect(dav.requests.filter((r) => r.method === 'PUT')).toEqual([])
    expect(dav.remoteFiles()).toEqual([])
    expect((await ok<BackupDto[]>(IPC.backups.list)).find((b) => b.id === backup.id)).toMatchObject({ cloudStatus: 'error' })
  })

  it('cambiar el servidor o el usuario exige volver a escribir la contraseña de aplicación', async () => {
    const { ok, call } = await boot()
    await ok(IPC.cloud.configure, config())
    const other = new MockDav()
    extraServers.push(other)
    const otherUrl = await other.start()
    for (const change of [{ url: otherUrl }, { username: 'otra' }, { url: baseUrl.replace('127.0.0.1', 'localhost') }]) {
      expect(await call(IPC.cloud.configure, config({ ...change, password: '' })), JSON.stringify(change)).toMatchObject({
        ok: false,
        code: 'VALIDATION',
        message: expect.stringContaining('vuelve a escribir la contraseña')
      })
    }
    expect(other.requests).toEqual([])
    // Mismo servidor y usuario (otra carpeta): la contraseña guardada se conserva.
    expect(await ok<CloudBackupStatus>(IPC.cloud.configure, config({ url: `${baseUrl}sub/`, password: '' }))).toMatchObject({ hasPassword: true })
    // Con la contraseña escrita, el cambio de servidor sí se acepta.
    expect(await ok<CloudBackupStatus>(IPC.cloud.configure, config({ url: otherUrl }))).toMatchObject({ configured: true, hasPassword: true })
  })

  it('PROPFIND: el analizador es lineal ante XML hostil y acota tamaño y número de entradas', () => {
    const budget = 1500
    const hostile = [
      '<d:response>'.repeat(150_000),
      `<d:response><d:href>${'<'.repeat(1_900_000)}`,
      `<${'a'.repeat(1_900_000)}`,
      `<d:response ${'x'.repeat(1_900_000)}`,
      '<a:b:c:d:e:f '.repeat(150_000)
    ]
    for (const xml of hostile) {
      expect(xml.length).toBeLessThanOrEqual(MAX_TEXT_BYTES)
      const started = performance.now()
      parseMultistatus(xml)
      expect(performance.now() - started, xml.slice(0, 20)).toBeLessThan(budget)
    }
    expect(() => parseMultistatus(' '.repeat(MAX_TEXT_BYTES + 1))).toThrow(CloudError)
    const entry = '<d:response><d:href>/f</d:href></d:response>'
    expect(parseMultistatus(entry.repeat(MAX_MULTISTATUS_ENTRIES))).toHaveLength(MAX_MULTISTATUS_ENTRIES)
    expect(() => parseMultistatus(entry.repeat(MAX_MULTISTATUS_ENTRIES + 1))).toThrow('demasiados')
    // Etiquetas vacías, autocerradas y sin cerrar no rompen el resultado.
    expect(parseMultistatus('<d:response><d:href/><d:href>/a/b</d:href><d:getcontentlength>9999999999999999</d:getcontentlength></d:response><d:response>')).toEqual([
      { name: 'b', href: '/a/b', isCollection: false, sizeBytes: null, modifiedAt: null }
    ])
  })
})

describe('Ronda 3 (N-02, N-06)', () => {
  it('N-02: PROPFIND con comentarios, CDATA y entidades numéricas (como algunos servidores WebDAV)', () => {
    const xml = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
      <!-- <d:response><d:href>/fantasma</d:href></d:response> -->
      <d:response><d:href><![CDATA[/dav/POS-Desktop/a&b.enc]]></d:href><d:propstat><d:prop><d:getcontentlength>10</d:getcontentlength></d:prop></d:propstat></d:response>
      <D:RESPONSE><D:HREF>/dav/POS-Desktop&#47;x&#x2D;y.enc</D:HREF></D:RESPONSE>
      <d:response><d:href>/dav/<![CDATA[</d:href></d:response>]]>z.enc</d:href></d:response>
    </d:multistatus>`
    expect(parseMultistatus(xml).map((e) => [e.href, e.name, e.sizeBytes])).toEqual([
      ['/dav/POS-Desktop/a&b.enc', 'a&b.enc', 10],
      ['/dav/POS-Desktop/x-y.enc', 'x-y.enc', null],
      ['/dav/</d:href></d:response>z.enc', 'd:response>z.enc', null]
    ])
    expect(xmlText(' &lt;a&gt; &amp;amp; &quot;&apos; &#0; &#x110000; ')).toBe('<a> &amp; "\' &#0; &#x110000;')
    // Comentario o CDATA sin cerrar: se ignora el resto, sin colgarse.
    expect(parseMultistatus('<d:response><d:href>/a</d:href></d:response><!-- sin cierre <d:response><d:href>/b</d:href></d:response>')).toHaveLength(1)
    const started = performance.now()
    parseMultistatus('<!--<![CDATA['.repeat(140_000))
    parseMultistatus('<!'.repeat(900_000))
    expect(performance.now() - started).toBeLessThan(1500)
  })

  it('N-06: una subida que no termina se corta por el plazo total aunque el socket siga vivo', async () => {
    const { ok, call } = await boot({ timeoutMs: 20_000, uploadDeadlineMs: 400 })
    await ok(IPC.cloud.configure, config())
    dav.modeFor = { PUT: 'hang' }
    const started = Date.now()
    expect(await call(IPC.cloud.upload)).toMatchObject({ ok: false, code: 'CLOUD_FAILED', message: expect.stringContaining('tiempo') })
    expect(Date.now() - started).toBeLessThan(5000)
    // La cola queda libre: la siguiente subida funciona.
    dav.modeFor = {}
    expect(await ok<CloudUploadResult>(IPC.cloud.upload)).toMatchObject({ backup: { cloudStatus: 'uploaded' } })
  })

  it('allowedOrigin se calcula una vez y se invalida al configurar o borrar', async () => {
    let loads = 0
    const secrets = memorySecretStore()
    const counting: SecretStore = { ...secrets, decrypt: (d) => (loads++, secrets.decrypt(d)) }
    const { ok, app: a } = await boot({ secrets: counting, allowInsecureHttp: true })
    await ok(IPC.cloud.configure, config({ url: 'https://nube.ejemplo.mx/dav/' }))
    loads = 0
    for (let i = 0; i < 50; i++) expect(a.services.cloud.allowedOrigin()).toBe('https://nube.ejemplo.mx')
    expect(loads).toBeLessThanOrEqual(1)
    await ok(IPC.cloud.configure, config({ url: 'https://otra.ejemplo.mx/dav/' }))
    expect(a.services.cloud.allowedOrigin()).toBe('https://otra.ejemplo.mx')
    await ok(IPC.cloud.clear)
    expect(a.services.cloud.allowedOrigin()).toBeNull()
  })
})

describe('Windows: PUT con Expect: 100-continue', () => {
  it('un rechazo llega antes de enviar el cuerpo; un servidor que ignora Expect recibe el cuerpo tras la espera', async () => {
    const { ok, call } = await boot()
    await ok(IPC.cloud.configure, config())
    dav.modeFor = { PUT: '507' }
    expect(await call(IPC.cloud.upload)).toMatchObject({ ok: false, message: expect.stringContaining('(507)') })
    expect(dav.expectSeen).toBe(1)
    dav.modeFor = {}
    dav.ignoreExpect = true
    const started = Date.now()
    expect(await ok<CloudUploadResult>(IPC.cloud.upload)).toMatchObject({ backup: { cloudStatus: 'uploaded' } })
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)
    expect(dav.expectSeen).toBe(2)
  })
})

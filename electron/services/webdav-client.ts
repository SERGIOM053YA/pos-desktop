import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { createReadStream, createWriteStream, renameSync, rmSync } from 'node:fs'
import http, { type IncomingMessage, type RequestOptions } from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { Transform, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'

/**
 * Bloque 4C: cliente WebDAV mínimo (Nextcloud / ownCloud) con `node:https`, sin dependencias.
 * Seguridad de red:
 * - Solo HTTPS (HTTP plano únicamente con `allowInsecureHttp`, que solo usan las pruebas).
 * - Cada petición va al origen exacto configurado y dentro de su ruta base; nunca se siguen redirecciones.
 * - SSRF: se rechazan direcciones privadas, locales, de enlace local, CGNAT, multicast y sin especificar,
 *   salvo que el dueño marque explícitamente «servidor en mi red local». La validación se hace en la
 *   resolución DNS de cada conexión (no antes), así que un DNS que cambia de respuesta no la evade.
 * - Certificados TLS siempre verificados; credenciales solo en la cabecera Authorization.
 */
export type CloudErrorKind =
  | 'config'
  | 'unauthorized'
  | 'forbidden'
  | 'quota'
  | 'not_found'
  | 'conflict'
  | 'redirect'
  | 'blocked_address'
  | 'timeout'
  | 'network'
  | 'tls'
  | 'http'
  | 'integrity'

export class CloudError extends Error {
  constructor(
    readonly kind: CloudErrorKind,
    message: string,
    readonly status?: number
  ) {
    super(message)
    this.name = 'CloudError'
  }
}

/** Normaliza y valida la URL base: origen HTTPS, sin credenciales, consulta ni fragmento; termina en «/». */
export function parseWebDavBase(raw: string, allowInsecureHttp = false): URL {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new CloudError('config', 'La URL WebDAV no es válida')
  }
  if (url.protocol !== 'https:' && !(allowInsecureHttp && url.protocol === 'http:')) {
    throw new CloudError('config', 'La URL WebDAV debe empezar con https:// (conexión cifrada)')
  }
  if (url.username || url.password) throw new CloudError('config', 'No incluyas usuario ni contraseña dentro de la URL')
  if (url.search || url.hash) throw new CloudError('config', 'La URL WebDAV no debe llevar «?» ni «#»')
  if (!url.hostname) throw new CloudError('config', 'La URL WebDAV no tiene servidor')
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url
}

const v4 = (ip: string) => ip.split('.').map(Number) as [number, number, number, number]

/** Direcciones que no son Internet pública (RFC 1918, loopback, enlace local, CGNAT, ULA, etc.). */
export function isPrivateAddress(ip: string): boolean {
  const family = isIP(ip)
  if (family === 4) {
    const [a, b] = v4(ip)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    )
  }
  if (family === 6) {
    const lower = ip.toLowerCase()
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower)
    if (mapped) return isPrivateAddress(mapped[1]!)
    if (lower === '::' || lower === '::1') return true
    const first = Number.parseInt(lower.split(':')[0] || '0', 16)
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00
  }
  return true
}

export interface WebDavOptions {
  baseUrl: string
  username: string
  password: string
  allowPrivateNetwork: boolean
  /** Solo pruebas (servidor simulado local). */
  allowInsecureHttp?: boolean
  /** Inactividad máxima del socket. */
  timeoutMs?: number
  signal?: AbortSignal
}

export interface RemoteEntry {
  name: string
  href: string
  isCollection: boolean
  sizeBytes: number | null
  modifiedAt: string | null
}

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TEXT_BYTES = 5 * 1024 * 1024

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void

export class WebDavClient {
  readonly base: URL
  private readonly auth: string

  constructor(private readonly options: WebDavOptions) {
    this.base = parseWebDavBase(options.baseUrl, options.allowInsecureHttp)
    if (isIP(this.base.hostname.replace(/^\[|\]$/g, '')) && !options.allowPrivateNetwork && isPrivateAddress(this.base.hostname.replace(/^\[|\]$/g, ''))) {
      throw new CloudError('blocked_address', 'La URL apunta a una dirección de red privada; activa «Servidor en mi red local» si es intencional')
    }
    this.auth = `Basic ${Buffer.from(`${options.username}:${options.password}`, 'utf8').toString('base64')}`
  }

  get origin(): string {
    return this.base.origin
  }

  /** URL de una ruta relativa a la base. Cada segmento se codifica; nunca sale del origen ni de la ruta base. */
  urlFor(segments: string[], collection = false): URL {
    for (const s of segments) {
      if (s.length === 0 || s === '.' || s === '..' || /[\\/\u0000-\u001f]/.test(s)) throw new CloudError('config', 'Ruta remota no válida')
    }
    const path = segments.map(encodeURIComponent).join('/') + (collection && segments.length > 0 ? '/' : '')
    const url = new URL(path, this.base)
    if (url.origin !== this.base.origin || !url.pathname.startsWith(this.base.pathname)) throw new CloudError('config', 'Ruta remota fuera de la carpeta configurada')
    return url
  }

  /** Resolución DNS que rechaza direcciones privadas en cada conexión (anti DNS rebinding). */
  private lookup = (hostname: string, opts: { all?: boolean; family?: number }, callback: LookupCallback): void => {
    dnsLookup(hostname, { all: true, family: opts.family ?? 0 }, (error, addresses) => {
      if (error) return callback(error, [])
      const list = addresses as LookupAddress[]
      if (list.length === 0) return callback(Object.assign(new Error('Sin dirección'), { code: 'ENOTFOUND' }), [])
      if (!this.options.allowPrivateNetwork && list.some((a) => isPrivateAddress(a.address))) {
        return callback(Object.assign(new Error('blocked'), { code: 'POS_BLOCKED_ADDRESS' }), [])
      }
      if (opts.all) callback(null, list)
      else callback(null, list[0]!.address, list[0]!.family)
    })
  }

  private request(
    method: string,
    url: URL,
    headers: Record<string, string | number>,
    body?: () => NodeJS.ReadableStream
  ): Promise<IncomingMessage> {
    if (url.origin !== this.base.origin) return Promise.reject(new CloudError('redirect', 'Destino fuera del servidor configurado'))
    const transport = url.protocol === 'https:' ? https : http
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const options: RequestOptions = {
      method,
      headers: { 'User-Agent': 'POS-Desktop', Authorization: this.auth, ...headers },
      lookup: this.lookup as unknown as RequestOptions['lookup'],
      signal: this.options.signal,
      agent: false
    }
    return new Promise((resolve, reject) => {
      const req = transport.request(url, options, (res) => {
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400) {
          res.resume()
          reject(new CloudError('redirect', 'El servidor respondió con una redirección; por seguridad no se sigue. Revisa la URL WebDAV.', status))
          return
        }
        resolve(res)
      })
      req.setTimeout(timeoutMs, () => req.destroy(new CloudError('timeout', `El servidor no respondió en ${Math.round(timeoutMs / 1000)} s`)))
      req.on('error', (error) => reject(mapNetworkError(error)))
      if (body) {
        pipeline(body(), req).catch((error: unknown) => {
          req.destroy(error instanceof Error ? error : new Error(String(error)))
        })
      } else {
        req.end()
      }
    })
  }

  private async text(res: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of res) {
      size += (chunk as Buffer).length
      if (size > MAX_TEXT_BYTES) {
        res.destroy()
        throw new CloudError('http', 'Respuesta del servidor demasiado grande')
      }
      chunks.push(chunk as Buffer)
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  private async expect(res: IncomingMessage, ok: number[]): Promise<void> {
    const status = res.statusCode ?? 0
    if (ok.includes(status)) {
      res.resume()
      return
    }
    res.resume()
    throw httpError(status)
  }

  /** PROPFIND con Depth 0 o 1. 404 → null. */
  async propfind(url: URL, depth: 0 | 1): Promise<RemoteEntry[] | null> {
    const body = '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>'
    const res = await this.request('PROPFIND', url, { Depth: String(depth), 'Content-Type': 'application/xml; charset=utf-8', 'Content-Length': Buffer.byteLength(body) }, () =>
      bufferStream(Buffer.from(body, 'utf8'))
    )
    const status = res.statusCode ?? 0
    if (status === 404) {
      res.resume()
      return null
    }
    if (status !== 207 && status !== 200) {
      res.resume()
      throw httpError(status)
    }
    return parseMultistatus(await this.text(res))
  }

  /** Crea una carpeta; si ya existe (405) no es error. */
  async mkcol(url: URL): Promise<'created' | 'exists'> {
    const res = await this.request('MKCOL', url, { 'Content-Length': 0 })
    const status = res.statusCode ?? 0
    res.resume()
    if (status === 201) return 'created'
    if (status === 405) return 'exists'
    throw httpError(status)
  }

  async put(url: URL, file: string, size: number): Promise<void> {
    const res = await this.request('PUT', url, { 'Content-Type': 'application/octet-stream', 'Content-Length': size }, () => createReadStream(file))
    await this.expect(res, [200, 201, 204])
  }

  async delete(url: URL): Promise<void> {
    const res = await this.request('DELETE', url, {})
    await this.expect(res, [200, 204, 404])
  }

  /** Descarga a `dest` (vía `.partial`), con tope de tamaño. */
  async download(url: URL, dest: string, maxBytes: number): Promise<number> {
    const res = await this.request('GET', url, {})
    const status = res.statusCode ?? 0
    if (status !== 200) {
      res.resume()
      throw httpError(status)
    }
    let size = 0
    const cap = new Transform({
      transform(chunk: Buffer, _enc, done: TransformCallback) {
        size += chunk.length
        if (size > maxBytes) done(new CloudError('http', 'El archivo remoto excede el tamaño permitido'))
        else done(null, chunk)
      }
    })
    const partial = `${dest}.partial`
    try {
      await pipeline(res, cap, createWriteStream(partial))
      renameSync(partial, dest)
    } catch (error) {
      rmSync(partial, { force: true })
      throw error instanceof CloudError ? error : mapNetworkError(error)
    }
    return size
  }
}

function bufferStream(data: Buffer): NodeJS.ReadableStream {
  return new Transform({
    construct(done) {
      this.push(data)
      this.push(null)
      done()
    },
    transform(_chunk, _enc, done) {
      done()
    }
  })
}

/** Errores HTTP con mensajes claros para el usuario. */
export function httpError(status: number): CloudError {
  switch (status) {
    case 401:
      return new CloudError('unauthorized', 'El servidor rechazó el usuario o la contraseña de aplicación (401)', status)
    case 403:
      return new CloudError('forbidden', 'La cuenta no tiene permiso para escribir en esa carpeta (403)', status)
    case 404:
      return new CloudError('not_found', 'La carpeta o el archivo no existe en el servidor (404). Revisa la URL WebDAV.', status)
    case 409:
      return new CloudError('conflict', 'La carpeta superior no existe en el servidor (409). Revisa la URL WebDAV.', status)
    case 413:
    case 507:
      return new CloudError('quota', `El espacio en la nube está lleno (${status}): la cuota de la cuenta no alcanza. Borra respaldos antiguos o reduce cuántos se conservan.`, status)
    default:
      return new CloudError('http', `El servidor respondió con un error (${status})`, status)
  }
}

export function mapNetworkError(error: unknown): CloudError {
  if (error instanceof CloudError) return error
  const code = (error as NodeJS.ErrnoException | null)?.code ?? ''
  const name = (error as Error | null)?.name ?? ''
  if (code === 'POS_BLOCKED_ADDRESS') {
    return new CloudError('blocked_address', 'El servidor resuelve a una dirección de red privada; activa «Servidor en mi red local» si es intencional')
  }
  if (name === 'AbortError' || code === 'ABORT_ERR') return new CloudError('timeout', 'La subida se canceló por tiempo')
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') return new CloudError('timeout', 'El servidor no respondió a tiempo')
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(code)) {
    return new CloudError('tls', 'El certificado HTTPS del servidor no es válido; no se envió nada')
  }
  return new CloudError('network', `Sin conexión con el servidor de respaldos${code ? ` (${code})` : ''}. Se reintentará en el siguiente respaldo.`)
}

const tag = (name: string) => `(?:[A-Za-z][\\w.-]*:)?${name}`

/** Lee una respuesta 207 Multi-Status (prefijos de espacio de nombres variables). */
export function parseMultistatus(xml: string): RemoteEntry[] {
  const entries: RemoteEntry[] = []
  const responseRe = new RegExp(`<${tag('response')}\\b[^>]*>([\\s\\S]*?)</${tag('response')}>`, 'g')
  const pick = (block: string, name: string) => new RegExp(`<${tag(name)}\\b[^>]*>([\\s\\S]*?)</${tag(name)}>`).exec(block)?.[1]?.trim() ?? null
  for (const match of xml.matchAll(responseRe)) {
    const block = match[1]!
    const href = pick(block, 'href')
    if (!href) continue
    let decoded: string
    try {
      decoded = decodeURIComponent(href.replace(/&amp;/g, '&'))
    } catch {
      continue
    }
    const isCollection = new RegExp(`<${tag('collection')}\\b`).test(block)
    const name = decoded.replace(/\/+$/, '').split('/').pop() ?? ''
    const length = pick(block, 'getcontentlength')
    const modified = pick(block, 'getlastmodified')
    const parsedLength = length !== null && /^\d+$/.test(length) ? Number(length) : null
    const modifiedMs = modified ? Date.parse(modified) : Number.NaN
    entries.push({
      name,
      href: decoded,
      isCollection,
      sizeBytes: parsedLength,
      modifiedAt: Number.isNaN(modifiedMs) ? null : new Date(modifiedMs).toISOString()
    })
  }
  return entries
}

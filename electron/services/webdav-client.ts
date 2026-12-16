import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { createReadStream, createWriteStream, renameSync, rmSync } from 'node:fs'
import http, { type IncomingMessage, type RequestOptions } from 'node:http'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'
import { Transform, type Readable, type TransformCallback } from 'node:stream'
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

/** Rangos IPv4 que no son Internet pública (RFC 6890 y relacionados). */
const PRIVATE_V4: Array<[string, number]> = [
  ['0.0.0.0', 8], // «esta red»
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // enlace local
  ['172.16.0.0', 12], // RFC 1918
  ['192.0.0.0', 24], // asignaciones IETF
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // relé 6to4
  ['192.168.0.0', 16], // RFC 1918
  ['198.18.0.0', 15], // pruebas de rendimiento
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4] // reservado + difusión 255.255.255.255
]

/**
 * Rangos IPv6 bloqueados. Todo lo que incrusta una IPv4 (mapeadas, compatibles, NAT64, 6to4, Teredo) se
 * bloquea completo: así no hay forma de llegar a 127.0.0.1 o a la LAN «disfrazada» de IPv6.
 */
const PRIVATE_V6: Array<[string, number]> = [
  ['::', 96], // sin especificar, loopback e IPv4-compatibles (::a.b.c.d)
  ['::ffff:0:0', 96], // IPv4 mapeadas
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48], // NAT64 local
  ['100::', 64], // descarte
  ['2001::', 32], // Teredo
  ['2001:db8::', 32], // documentación
  ['2002::', 16], // 6to4
  ['fc00::', 7], // ULA
  ['fe80::', 10], // enlace local
  ['fec0::', 10], // sitio local (obsoleto)
  ['ff00::', 8] // multicast
]

// Dos listas separadas a propósito: BlockList compara una IPv4 contra reglas IPv6 de ::ffff:0:0/96, así que
// mezclarlas haría que TODA IPv4 pareciera privada.
const blockedV4 = new BlockList()
for (const [net, prefix] of PRIVATE_V4) blockedV4.addSubnet(net, prefix, 'ipv4')
const blockedV6 = new BlockList()
for (const [net, prefix] of PRIVATE_V6) blockedV6.addSubnet(net, prefix, 'ipv6')

/** Direcciones que no son Internet pública. Cualquier texto que no sea una IP se trata como privado. */
export function isPrivateAddress(ip: string): boolean {
  const family = isIP(ip)
  if (family === 4) return blockedV4.check(ip, 'ipv4')
  if (family === 6) return blockedV6.check(ip, 'ipv6')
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
/** Tope de una respuesta de texto (PROPFIND). Una carpeta con cientos de respaldos ocupa ~100 KB. */
export const MAX_TEXT_BYTES = 2 * 1024 * 1024
/** Máximo de entradas que se aceptan de un PROPFIND. */
export const MAX_MULTISTATUS_ENTRIES = 5000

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
    const expectContinue = method === 'PUT' && body !== undefined
    const options: RequestOptions = {
      method,
      headers: { 'User-Agent': 'POS-Desktop', Authorization: this.auth, ...(expectContinue ? { Expect: '100-continue' } : {}), ...headers },
      lookup: this.lookup as unknown as RequestOptions['lookup'],
      signal: this.options.signal,
      agent: false
    }
    return new Promise((resolve, reject) => {
      // El cuerpo se abre aquí para poder cerrarlo SIEMPRE antes de terminar: si el servidor responde (401,
      // 403, 507…) sin leerlo todo, o la conexión falla, el descriptor del archivo no queda abierto (en
      // Windows un archivo abierto impide borrarlo o moverlo).
      let source: NodeJS.ReadableStream | undefined
      try {
        source = body?.()
      } catch (error) {
        reject(mapNetworkError(error))
        return
      }
      let settled = false
      const settle = (finish: () => void) => {
        if (settled) return
        settled = true
        void closeStream(source).then(finish)
      }
      const req = transport.request(url, options, (res) => {
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400) {
          res.resume()
          settle(() => reject(new CloudError('redirect', 'El servidor respondió con una redirección; por seguridad no se sigue. Revisa la URL WebDAV.', status)))
          return
        }
        settle(() => resolve(res))
      })
      req.setTimeout(timeoutMs, () => req.destroy(new CloudError('timeout', `El servidor no respondió en ${Math.round(timeoutMs / 1000)} s`)))
      req.on('error', (error) => settle(() => reject(mapNetworkError(error))))
      if (source) {
        const body = source
        let started = false
        const send = () => {
          if (started || settled) return
          started = true
          pipeline(body, req).catch((error: unknown) => {
            req.destroy(error instanceof Error ? error : new Error(String(error)))
          })
        }
        if (expectContinue) {
          // «Expect: 100-continue»: el cuerpo solo sale cuando el servidor lo acepta. Si rechaza (401, 403, 507)
          // responde antes de recibir nada, y el error llega tal cual. Sin esto, en Windows el servidor cierra
          // la conexión a media subida y el reset de TCP borra la respuesta: el usuario vería «sin conexión»
          // en lugar de «sin permiso» o «cuota llena». Servidores que ignoran Expect: se envía tras 1 s.
          req.once('continue', send)
          const fallback = setTimeout(send, CONTINUE_FALLBACK_MS)
          fallback.unref()
          req.once('close', () => clearTimeout(fallback))
          req.flushHeaders()
        } else {
          send()
        }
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

const CLOSE_GUARD_MS = 5000
/** Espera máxima de «100 Continue» antes de enviar el cuerpo de todos modos (como curl). */
const CONTINUE_FALLBACK_MS = 1000

/** Destruye (si hace falta) un flujo de lectura y espera a que libere su descriptor. */
function closeStream(stream: NodeJS.ReadableStream | undefined): Promise<void> {
  if (!stream) return Promise.resolve()
  const readable = stream as Readable
  if (readable.closed) return Promise.resolve()
  return new Promise((resolve) => {
    // Tope de seguridad: un flujo que nunca emitiera 'close' no debe colgar la cola de subidas.
    const guard = setTimeout(resolve, CLOSE_GUARD_MS)
    guard.unref()
    readable.once('close', () => {
      clearTimeout(guard)
      resolve()
    })
    readable.destroy()
  })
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
  if (name === 'AbortError' || name === 'TimeoutError' || code === 'ABORT_ERR') return new CloudError('timeout', 'La subida se canceló por tiempo')
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') return new CloudError('timeout', 'El servidor no respondió a tiempo')
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(code)) {
    return new CloudError('tls', 'El certificado HTTPS del servidor no es válido; no se envió nada')
  }
  return new CloudError('network', `Sin conexión con el servidor de respaldos${code ? ` (${code})` : ''}. Se reintentará en el siguiente respaldo.`)
}

/** Etiqueta XML: «<prefijo:nombre ...>» o «</prefijo:nombre>». Sin cuantificadores anidados (lineal). */
const TAG_RE = /<(\/?)(?:[A-Za-z_][\w.-]{0,64}:)?([A-Za-z_][\w.-]{0,64})(?:\s[^<>]{0,1024})?\/?>/g

/**
 * Lee una respuesta 207 Multi-Status (prefijos de espacio de nombres variables). Recorre las etiquetas una
 * sola vez (tiempo lineal, sin retroceso) y acepta como máximo MAX_MULTISTATUS_ENTRIES respuestas.
 */
export function parseMultistatus(input: string): RemoteEntry[] {
  if (input.length > MAX_TEXT_BYTES) throw new CloudError('http', 'Respuesta del servidor demasiado grande')
  const entries: RemoteEntry[] = []
  let current: { href: string | null; collection: boolean; length: string | null; modified: string | null } | null = null
  let capture: { field: 'href' | 'length' | 'modified'; start: number } | null = null
  const xml = flattenOpaque(input)
  TAG_RE.lastIndex = 0
  for (let m = TAG_RE.exec(xml); m !== null; m = TAG_RE.exec(xml)) {
    const closing = m[1] === '/'
    const name = m[2]!.toLowerCase()
    if (!closing) {
      if (name === 'response') {
        current = { href: null, collection: false, length: null, modified: null }
        capture = null
      } else if (current) {
        if (name === 'collection') current.collection = true
        const field = name === 'href' ? 'href' : name === 'getcontentlength' ? 'length' : name === 'getlastmodified' ? 'modified' : null
        if (field && !m[0].endsWith('/>')) capture = { field, start: TAG_RE.lastIndex }
      }
      continue
    }
    if (current && capture && (name === 'href' || name === 'getcontentlength' || name === 'getlastmodified')) {
      const value = xmlText(xml.slice(capture.start, m.index))
      if (current[capture.field] === null) current[capture.field] = value
      capture = null
    } else if (name === 'response' && current) {
      const entry = toEntry(current)
      current = null
      if (entry) {
        entries.push(entry)
        if (entries.length > MAX_MULTISTATUS_ENTRIES) throw new CloudError('http', 'La carpeta remota tiene demasiados archivos')
      }
    }
  }
  return entries
}

/**
 * Quita comentarios y convierte secciones CDATA en texto escapado, en una sola pasada con indexOf (lineal).
 * Así nada dentro de un comentario o un CDATA puede contarse como etiqueta.
 */
function flattenOpaque(xml: string): string {
  if (!xml.includes('<!')) return xml
  const out: string[] = []
  let at = 0
  for (;;) {
    const start = xml.indexOf('<!', at)
    if (start === -1) break
    if (xml.startsWith('<!--', start)) {
      const end = xml.indexOf('-->', start + 4)
      out.push(xml.slice(at, start))
      at = end === -1 ? xml.length : end + 3
    } else if (xml.startsWith('<![CDATA[', start)) {
      const end = xml.indexOf(']]>', start + 9)
      const inner = xml.slice(start + 9, end === -1 ? xml.length : end)
      out.push(xml.slice(at, start), inner.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'))
      at = end === -1 ? xml.length : end + 3
    } else {
      out.push(xml.slice(at, start + 2))
      at = start + 2
    }
  }
  out.push(xml.slice(at))
  return out.join('')
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

/** Texto de un elemento: decodifica entidades XML (con nombre y numéricas). */
export function xmlText(raw: string): string {
  return raw.trim().replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos);/g, (whole, ref: string) => {
    if (ref[0] !== '#') return ENTITIES[ref]!
    const code = ref[1] === 'x' ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })
}

function toEntry(raw: { href: string | null; collection: boolean; length: string | null; modified: string | null }): RemoteEntry | null {
  if (!raw.href) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(raw.href)
  } catch {
    return null
  }
  const name = decoded.replace(/\/+$/, '').split('/').pop() ?? ''
  const parsedLength = raw.length !== null && /^\d{1,15}$/.test(raw.length) ? Number(raw.length) : null
  const modifiedMs = raw.modified ? Date.parse(raw.modified) : Number.NaN
  return {
    name,
    href: decoded,
    isCollection: raw.collection,
    sizeBytes: parsedLength,
    modifiedAt: Number.isNaN(modifiedMs) ? null : new Date(modifiedMs).toISOString()
  }
}

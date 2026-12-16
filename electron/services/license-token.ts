/**
 * Bloque 4C: formato y verificación de licencias firmadas con Ed25519 (`node:crypto`, sin dependencias).
 *
 * Token compacto: `POS1.<payload base64url>.<firma base64url>`. La firma cubre el texto ASCII
 * `POS1.<payload base64url>` (el prefijo de versión queda firmado). Solo se acepta la codificación
 * canónica: volver a codificar los bytes decodificados debe dar exactamente el mismo texto, así que no
 * hay dos tokens distintos para la misma firma.
 *
 * Este módulo solo VERIFICA: no contiene código de firma ni maneja llaves privadas (eso vive en
 * tools/license-signer.ts, fuera del instalador). No importa nada del proyecto con alias porque la
 * herramienta del dueño, que corre con Node directamente, también lo usa para validar el formato.
 */
import { createPublicKey, verify, type KeyObject } from 'node:crypto'

export const TOKEN_PREFIX = 'POS1'
export const ISSUABLE_TYPES = ['owner_permanent', 'monthly', 'annual'] as const
export type IssuableLicenseType = (typeof ISSUABLE_TYPES)[number]
/**
 * Además de las licencias, el dueño puede firmar un «ajuste de reloj» (`clock_reset`) para un equipo cuyo
 * reloj se adelantó por error: vale como máximo 72 h desde su emisión y no es una licencia.
 */
export const TOKEN_TYPES = [...ISSUABLE_TYPES, 'clock_reset'] as const
export type TokenType = (typeof TOKEN_TYPES)[number]
export const CLOCK_RESET_MAX_MS = 72 * 60 * 60 * 1000

/** Huella de equipo: 20 caracteres Crockford base32 en 5 grupos de 4 (100 bits de SHA-256). */
export const MACHINE_ID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){4}$/

export interface LicensePayload {
  v: 1
  /** Identificador aleatorio de la licencia (para auditoría y soporte). */
  id: string
  type: TokenType
  machineId: string
  customer: string
  issuedAt: string
  /** null solo en owner_permanent; en clock_reset, fin de su ventana de uso. */
  expiresAt: string | null
}

export type VerifyFailure = 'format' | 'signature' | 'payload' | 'machine'
export type VerifyResult = { ok: true; payload: LicensePayload } | { ok: false; reason: VerifyFailure; message: string }

const B64URL = /^[A-Za-z0-9_-]+$/
const PAYLOAD_KEYS = ['customer', 'expiresAt', 'id', 'issuedAt', 'machineId', 'type', 'v']
const MAX_TOKEN_LENGTH = 4096

export const toB64Url = (data: Buffer) => data.toString('base64url')

/** Decodifica base64url solo si es la forma canónica; null en cualquier otro caso. */
function fromCanonicalB64Url(text: string): Buffer | null {
  if (!B64URL.test(text)) return null
  const data = Buffer.from(text, 'base64url')
  return toB64Url(data) === text ? data : null
}

const isIsoInstant = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value) && !Number.isNaN(Date.parse(value))

/** Normaliza la huella escrita por una persona (minúsculas, espacios). */
export function normalizeMachineId(value: string): string {
  return value.trim().toUpperCase()
}

/** Valida la forma del payload sin confiar en nada: claves exactas, tipos y coherencia de fechas. */
export function parsePayload(value: unknown): LicensePayload | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const p = value as Record<string, unknown>
  if (Object.keys(p).sort().join(',') !== PAYLOAD_KEYS.join(',')) return null
  if (p.v !== 1) return null
  if (typeof p.id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(p.id)) return null
  if (typeof p.type !== 'string' || !(TOKEN_TYPES as readonly string[]).includes(p.type)) return null
  if (typeof p.machineId !== 'string' || !MACHINE_ID_PATTERN.test(p.machineId)) return null
  if (typeof p.customer !== 'string' || p.customer.trim().length === 0 || p.customer.length > 120) return null
  if (!isIsoInstant(p.issuedAt)) return null
  if (p.type === 'owner_permanent') {
    if (p.expiresAt !== null) return null
  } else if (!isIsoInstant(p.expiresAt) || Date.parse(p.expiresAt) <= Date.parse(p.issuedAt)) {
    return null
  } else if (p.type === 'clock_reset' && Date.parse(p.expiresAt) - Date.parse(p.issuedAt) > CLOCK_RESET_MAX_MS) {
    return null
  }
  return {
    v: 1,
    id: p.id,
    type: p.type as TokenType,
    machineId: p.machineId,
    customer: p.customer,
    issuedAt: p.issuedAt,
    expiresAt: (p.expiresAt as string | null) ?? null
  }
}

/** Carga una llave pública Ed25519 (PEM SPKI). Lanza si no es Ed25519. */
export function loadPublicKey(pem: string | KeyObject): KeyObject {
  const key = typeof pem === 'string' ? createPublicKey(pem) : pem
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') throw new Error('La llave pública no es Ed25519')
  return key
}

/**
 * Verifica firma, forma y, si se indica, que la licencia sea de este equipo. Nunca lanza.
 * La fecha (vencimiento y gracia) la evalúa quien llama con su propio reloj.
 */
export function verifyLicense(token: string, publicKey: string | KeyObject, expectedMachineId: string | null): VerifyResult {
  const fail = (reason: VerifyFailure, message: string): VerifyResult => ({ ok: false, reason, message })
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return fail('format', 'La clave de licencia no tiene el formato correcto')
  const parts = token.trim().split('.')
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return fail('format', 'La clave de licencia no tiene el formato correcto')
  const [, payloadText, signatureText] = parts as [string, string, string]
  const payloadBytes = fromCanonicalB64Url(payloadText)
  const signature = fromCanonicalB64Url(signatureText)
  if (!payloadBytes || !signature || signature.length !== 64) return fail('format', 'La clave de licencia no tiene el formato correcto')

  let key: KeyObject
  try {
    key = loadPublicKey(publicKey)
  } catch {
    return fail('signature', 'La llave pública de la aplicación no es válida')
  }
  let valid = false
  try {
    valid = verify(null, Buffer.from(`${TOKEN_PREFIX}.${payloadText}`, 'ascii'), key, signature)
  } catch {
    valid = false
  }
  if (!valid) return fail('signature', 'La firma de la licencia no es válida: la clave fue alterada o no la emitió el dueño')

  let json: unknown
  try {
    json = JSON.parse(payloadBytes.toString('utf8'))
  } catch {
    return fail('payload', 'El contenido de la licencia no es válido')
  }
  const payload = parsePayload(json)
  if (!payload) return fail('payload', 'El contenido de la licencia no es válido')
  if (expectedMachineId !== null && payload.machineId !== normalizeMachineId(expectedMachineId)) {
    return fail('machine', 'La licencia es de otro equipo: pide una para la huella de este equipo')
  }
  return { ok: true, payload }
}

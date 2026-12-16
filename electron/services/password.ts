import { randomBytes, randomInt, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto'
import { argon2Verify } from 'hash-wasm'

/**
 * Hash de contraseñas y códigos de recuperación.
 *
 * CONF-004: el algoritmo vigente es scrypt de `node:crypto` (sin binarios nativos de terceros,
 * que en un Windows limpio fallaban por falta del runtime de VC++). Los hashes Argon2id que ya
 * existan en bases instaladas se siguen verificando con hash-wasm (WebAssembly puro) y se
 * reemplazan por scrypt en el siguiente inicio de sesión correcto (`needsRehash`).
 */
export interface PasswordHasher {
  hash(plain: string): Promise<string>
  /** Nunca lanza: un hash vacío, malformado o de formato desconocido devuelve `false`. */
  verify(hashed: string, plain: string): Promise<boolean>
  /** `true` si el hash no usa el formato y los parámetros vigentes y conviene regenerarlo. */
  needsRehash(hashed: string): boolean
}

export interface ScryptParams {
  N: number
  r: number
  p: number
}

/** Parámetros OWASP para scrypt: N = 2^15, r = 8, p = 1 (≈32 MiB de memoria por hash). */
export const PRODUCTION_SCRYPT: ScryptParams = { N: 32768, r: 8, p: 1 }

const PREFIX = 'scrypt'
const VERSION = 'v1'
const KEY_LENGTH = 32
const SALT_LENGTH = 16
const MAX_MEMORY = 64 * 1024 * 1024

/** Límites aceptados al verificar, para que un hash manipulado no dispare un DoS de CPU/memoria. */
const MIN_N = 2
const MAX_N = 2 ** 16
const MAX_R = 16
const MAX_P = 4
const B64URL = /^[A-Za-z0-9_-]+$/
const DECIMAL = /^[1-9][0-9]{0,6}$/

function deriveKey(plain: string, salt: Buffer, params: ScryptParams): Promise<Buffer> {
  const options: ScryptOptions = { N: params.N, r: params.r, p: params.p, maxmem: MAX_MEMORY }
  return new Promise((resolve, reject) => {
    scrypt(plain, salt, KEY_LENGTH, options, (error, key) => (error ? reject(error) : resolve(key)))
  })
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0
}

interface ParsedScrypt {
  params: ScryptParams
  salt: Buffer
  key: Buffer
}

/** Interpreta `scrypt$v1$N$r$p$salt$hash`; `null` ante cualquier desviación del formato o de los rangos. */
export function parseScryptHash(hashed: string): ParsedScrypt | null {
  if (typeof hashed !== 'string' || hashed.length > 256) return null
  const parts = hashed.split('$')
  if (parts.length !== 7 || parts[0] !== PREFIX || parts[1] !== VERSION) return null
  const [, , nText = '', rText = '', pText = '', saltText = '', keyText = ''] = parts
  if (!DECIMAL.test(nText) || !DECIMAL.test(rText) || !DECIMAL.test(pText)) return null
  const params = { N: Number(nText), r: Number(rText), p: Number(pText) }
  if (!isPowerOfTwo(params.N) || params.N < MIN_N || params.N > MAX_N) return null
  if (params.r > MAX_R || params.p > MAX_P) return null
  // scrypt usa 128·N·r bytes: se rechaza todo lo que no quepa en el tope de memoria.
  if (128 * params.N * params.r + 128 * params.r * params.p > MAX_MEMORY) return null
  if (!B64URL.test(saltText) || !B64URL.test(keyText)) return null
  const salt = Buffer.from(saltText, 'base64url')
  const key = Buffer.from(keyText, 'base64url')
  if (salt.length !== SALT_LENGTH || key.length !== KEY_LENGTH) return null
  // Rechaza codificaciones no canónicas (bits sobrantes) para que cada hash tenga una sola forma.
  if (salt.toString('base64url') !== saltText || key.toString('base64url') !== keyText) return null
  return { params, salt, key }
}

const ARGON2_LEGACY = /^\$argon2id\$v=19\$m=(\d{1,7}),t=(\d{1,3}),p=(\d{1,2})\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/
/** Argon2id heredado: solo se aceptan parámetros razonables (≤ 64 MiB, ≤ 10 iteraciones, ≤ 4 hilos). */
export function isSafeLegacyArgon2(hashed: string): boolean {
  if (typeof hashed !== 'string' || hashed.length > 256) return false
  const match = ARGON2_LEGACY.exec(hashed)
  if (!match) return false
  const m = Number(match[1])
  const t = Number(match[2])
  const p = Number(match[3])
  return m >= 8 && m <= 65536 && t >= 1 && t <= 10 && p >= 1 && p <= 4
}

export function createScryptHasher(params: ScryptParams = PRODUCTION_SCRYPT): PasswordHasher {
  // Mismas reglas que al verificar: un hasher nunca produce hashes que luego rechazaría.
  const sample = ['scrypt', 'v1', params.N, params.r, params.p, 'A'.repeat(22), 'A'.repeat(43)].join('$')
  if (!parseScryptHash(sample)) {
    throw new Error('Parámetros de scrypt fuera de rango')
  }
  return {
    async hash(plain) {
      const salt = randomBytes(SALT_LENGTH)
      const key = await deriveKey(plain, salt, params)
      return [PREFIX, VERSION, params.N, params.r, params.p, salt.toString('base64url'), key.toString('base64url')].join('$')
    },
    async verify(hashed, plain) {
      try {
        if (typeof plain !== 'string') return false
        const parsed = parseScryptHash(hashed)
        if (parsed) {
          const derived = await deriveKey(plain, parsed.salt, parsed.params)
          return derived.length === parsed.key.length && timingSafeEqual(derived, parsed.key)
        }
        if (isSafeLegacyArgon2(hashed)) return await argon2Verify({ password: plain, hash: hashed })
        return false
      } catch {
        return false
      }
    },
    needsRehash(hashed) {
      const parsed = parseScryptHash(hashed)
      return !parsed || parsed.params.N !== params.N || parsed.params.r !== params.r || parsed.params.p !== params.p
    }
  }
}

// Sin 0/O ni 1/I/L para que el código impreso se lea sin ambigüedad.
const RECOVERY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'

/** Código de recuperación de 20 caracteres en 4 grupos: ABCDE-FGHJK-MNPQR-STUVW. */
export function generateRecoveryCode(): string {
  const chars = Array.from({ length: 20 }, () => RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)])
  return [0, 5, 10, 15].map((i) => chars.slice(i, i + 5).join('')).join('-')
}

/** Normaliza lo que el usuario teclea: mayúsculas, sin guiones ni espacios. */
export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, '')
}

import { randomInt } from 'node:crypto'
import { hash, verify } from '@node-rs/argon2'

/** Hash de contraseñas con Argon2id (algoritmo por defecto de @node-rs/argon2). */
export interface PasswordHasher {
  hash(plain: string): Promise<string>
  verify(hashed: string, plain: string): Promise<boolean>
}

export interface Argon2Options {
  memoryCost: number
  timeCost: number
  parallelism: number
}

/** Parámetros mínimos recomendados por OWASP para Argon2id: 19 MiB, 2 iteraciones, 1 hilo. */
export const PRODUCTION_ARGON2: Argon2Options = { memoryCost: 19456, timeCost: 2, parallelism: 1 }

export function createArgon2Hasher(options: Argon2Options = PRODUCTION_ARGON2): PasswordHasher {
  return {
    hash: (plain) => hash(plain, options),
    async verify(hashed, plain) {
      try {
        return await verify(hashed, plain)
      } catch {
        return false
      }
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

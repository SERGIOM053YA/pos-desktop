import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb, type ScryptOptions } from 'node:crypto'
import { closeSync, createReadStream, createWriteStream, openSync, readSync, renameSync, rmSync, statSync } from 'node:fs'
import { Transform, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'

/**
 * Bloque 4C: formato versionado de respaldo cifrado `.sqlite.gz.enc`.
 *
 *   0  magic   "POSBKENC"           8 bytes
 *   8  versión 1                    1 byte
 *   9  kdf     1 = scrypt           1 byte
 *  10  log2(N) 15                   1 byte
 *  11  r       8                    1 byte
 *  12  p       1                    1 byte
 *  13  salt    aleatoria            16 bytes
 *  29  IV      aleatorio            12 bytes
 *  41  datos   AES-256-GCM(gzip(sqlite))
 * fin  authTag                      16 bytes
 *
 * La cabecera completa va como datos autenticados (AAD): cambiar la versión, los parámetros de scrypt,
 * la sal o el IV hace fallar el descifrado igual que cambiar un byte del contenido. Cada archivo usa sal
 * e IV nuevos (`randomBytes`), así que la misma frase nunca repite par llave/IV.
 */
export const ENC_MAGIC = Buffer.from('POSBKENC', 'ascii')
export const ENC_VERSION = 1
const KDF_SCRYPT = 1
const SALT_BYTES = 16
const IV_BYTES = 12
const TAG_BYTES = 16
export const HEADER_BYTES = ENC_MAGIC.length + 5 + SALT_BYTES + IV_BYTES
const DEFAULT_LOG2N = 15
const SCRYPT_R = 8
const SCRYPT_P = 1
/** Límites al leer: un archivo manipulado no puede pedir un costo de scrypt desmedido. */
const MIN_LOG2N = 14
const MAX_LOG2N = 17
/** Tope del archivo descomprimido (protege el disco ante una bomba gzip antes de validar la etiqueta). */
export const MAX_PLAIN_BYTES = 4 * 1024 * 1024 * 1024

export class BackupCryptoError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BackupCryptoError'
  }
}

function deriveKey(passphrase: string, salt: Buffer, log2n: number, r: number, p: number): Promise<Buffer> {
  const N = 2 ** log2n
  const options: ScryptOptions = { N, r, p, maxmem: 256 * N * r + 32 * 1024 * 1024 }
  return new Promise((resolve, reject) => {
    scryptCb(passphrase.normalize('NFC'), salt, 32, options, (error, key) => (error ? reject(error) : resolve(key)))
  })
}

function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true })
  } catch {
    // Un temporal bloqueado (antivirus) se reemplaza en la siguiente operación.
  }
}

/** Comprime con gzip y cifra con AES-256-GCM. Escribe a `<dest>.partial` y renombra solo al terminar. */
export async function encryptBackupFile(source: string, dest: string, passphrase: string, log2n = DEFAULT_LOG2N): Promise<{ bytes: number }> {
  if (passphrase.length === 0) throw new BackupCryptoError('Falta la frase de cifrado')
  const salt = randomBytes(SALT_BYTES)
  const iv = randomBytes(IV_BYTES)
  const header = Buffer.concat([ENC_MAGIC, Buffer.from([ENC_VERSION, KDF_SCRYPT, log2n, SCRYPT_R, SCRYPT_P]), salt, iv])
  const key = await deriveKey(passphrase, salt, log2n, SCRYPT_R, SCRYPT_P)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(header)
  key.fill(0)
  let headerSent = false
  const framing = new Transform({
    transform(chunk: Buffer, _enc, done: TransformCallback) {
      if (!headerSent) {
        headerSent = true
        this.push(header)
      }
      done(null, chunk)
    },
    flush(done: TransformCallback) {
      if (!headerSent) this.push(header)
      // El cifrador ya terminó (final) cuando este flush corre: la etiqueta está disponible.
      this.push(cipher.getAuthTag())
      done()
    }
  })
  const partial = `${dest}.partial`
  try {
    await pipeline(createReadStream(source), createGzip({ level: 6 }), cipher, framing, createWriteStream(partial, { flags: 'w' }))
    renameSync(partial, dest)
  } catch (error) {
    removeQuietly(partial)
    throw error
  }
  return { bytes: statSync(dest).size }
}

interface ParsedHeader {
  header: Buffer
  log2n: number
  r: number
  p: number
  salt: Buffer
  iv: Buffer
  tag: Buffer
  size: number
}

function readHeader(path: string): ParsedHeader {
  const size = statSync(path).size
  if (size < HEADER_BYTES + TAG_BYTES) throw new BackupCryptoError('El archivo no es un respaldo cifrado de POS Desktop')
  const fd = openSync(path, 'r')
  try {
    const header = Buffer.alloc(HEADER_BYTES)
    readSync(fd, header, 0, HEADER_BYTES, 0)
    const tag = Buffer.alloc(TAG_BYTES)
    readSync(fd, tag, 0, TAG_BYTES, size - TAG_BYTES)
    if (!header.subarray(0, ENC_MAGIC.length).equals(ENC_MAGIC)) throw new BackupCryptoError('El archivo no es un respaldo cifrado de POS Desktop')
    const [version, kdf, log2n, r, p] = header.subarray(ENC_MAGIC.length, ENC_MAGIC.length + 5)
    if (version !== ENC_VERSION) throw new BackupCryptoError(`Versión de cifrado no soportada (${version})`)
    if (kdf !== KDF_SCRYPT || log2n! < MIN_LOG2N || log2n! > MAX_LOG2N || r !== SCRYPT_R || p! < 1 || p! > 2) {
      throw new BackupCryptoError('Parámetros de cifrado no válidos')
    }
    const saltAt = ENC_MAGIC.length + 5
    return {
      header,
      log2n: log2n!,
      r: r!,
      p: p!,
      salt: header.subarray(saltAt, saltAt + SALT_BYTES),
      iv: header.subarray(saltAt + SALT_BYTES, saltAt + SALT_BYTES + IV_BYTES),
      tag,
      size
    }
  } finally {
    closeSync(fd)
  }
}

/**
 * Descifra y descomprime. Escribe a `<dest>.partial` y solo renombra a `dest` si la etiqueta GCM es
 * válida: con un byte alterado (contenido, cabecera o etiqueta) o una frase incorrecta no queda archivo.
 */
export async function decryptBackupFile(source: string, dest: string, passphrase: string, maxPlainBytes = MAX_PLAIN_BYTES): Promise<{ bytes: number }> {
  const parsed = readHeader(source)
  const key = await deriveKey(passphrase, parsed.salt, parsed.log2n, parsed.r, parsed.p)
  const decipher = createDecipheriv('aes-256-gcm', key, parsed.iv)
  key.fill(0)
  decipher.setAAD(parsed.header)
  decipher.setAuthTag(parsed.tag)
  let written = 0
  const limit = new Transform({
    transform(chunk: Buffer, _enc, done: TransformCallback) {
      written += chunk.length
      if (written > maxPlainBytes) done(new BackupCryptoError('El respaldo descomprimido excede el tamaño permitido'))
      else done(null, chunk)
    }
  })
  const partial = `${dest}.partial`
  try {
    if (parsed.size === HEADER_BYTES + TAG_BYTES) throw new BackupCryptoError('El respaldo cifrado está vacío')
    await pipeline(
      createReadStream(source, { start: HEADER_BYTES, end: parsed.size - TAG_BYTES - 1 }),
      decipher,
      createGunzip(),
      limit,
      createWriteStream(partial, { flags: 'w' })
    )
    renameSync(partial, dest)
  } catch (error) {
    removeQuietly(partial)
    if (error instanceof BackupCryptoError) throw error
    // Errores del disco (sin espacio, sin permiso) se informan tal cual; cualquier otro (etiqueta GCM
    // inválida o datos que no descomprimen) significa frase incorrecta o archivo alterado.
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code && /^E[A-Z]+$/.test(code) && code !== 'ERR_OSSL_BAD_DECRYPT') {
      throw new BackupCryptoError(`No se pudo escribir el respaldo descifrado (${code})`)
    }
    throw new BackupCryptoError('No se pudo descifrar: la frase de cifrado no coincide o el archivo fue alterado')
  }
  return { bytes: written }
}

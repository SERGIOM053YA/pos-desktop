import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { isProductImageFileName, PRODUCT_IMAGE_MAX_BYTES, type ProductImageExt } from '@shared/product-image'
import { AppError } from './errors'

/**
 * Bloque 4A · imágenes de producto. Los archivos viven fuera de SQLite, en `<userData>/product-images/`,
 * con nombre `<uuid>.<ext>` generado aquí; la base solo guarda ese nombre relativo (products.image_path).
 *
 * Reglas de seguridad:
 * - Solo PNG, JPEG y WebP: la extensión del archivo de origen debe estar permitida Y los magic bytes
 *   reales deben coincidir con ella (un .png que en realidad es otra cosa se rechaza).
 * - Máximo 5 MB, comprobado con fstat sobre el descriptor abierto y otra vez al leer (no se confía en
 *   un tamaño que cambie entre la comprobación y la lectura).
 * - Todo nombre que llega de fuera (base, IPC, protocolo) se valida con `isProductImageFileName`
 *   antes de tocar el disco: sin separadores, sin `..`, sin rutas absolutas.
 * - Cada descriptor se cierra en `finally`: en Windows (NTFS) un descriptor abierto bloquea el borrado.
 */

const MAGIC: Array<{ ext: ProductImageExt; test: (b: Buffer) => boolean }> = [
  { ext: 'png', test: (b) => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { ext: 'jpg', test: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    ext: 'webp',
    test: (b) => b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP'
  }
]

/** Extensiones aceptadas en el archivo de origen y el tipo real que deben tener. */
const SOURCE_EXT: Record<string, ProductImageExt> = { '.png': 'png', '.jpg': 'jpg', '.jpeg': 'jpg', '.webp': 'webp' }

/** Tipo real según los primeros bytes; null si no es PNG, JPEG ni WebP. */
export function detectImageType(head: Buffer): ProductImageExt | null {
  return MAGIC.find((m) => m.test(head))?.ext ?? null
}

const invalid = (message: string) => new AppError('VALIDATION', message, { image: message })

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

const QUARANTINE_DIR = '.huerfanas'
const QUARANTINE_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

export interface PruneResult {
  /** Imágenes sin referencia movidas a la cuarentena. */
  quarantined: string[]
  /** Imágenes que volvieron de la cuarentena porque otra vez las referencia un producto. */
  restored: string[]
  /** Archivos borrados: cuarentena vencida y restos `.partial`. */
  purged: string[]
}

function listDir(path: string): string[] {
  try {
    return readdirSync(path)
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
}

function statAge(path: string, now: number): number | null {
  try {
    const stat = lstatSync(path)
    return stat.isFile() ? now - stat.mtimeMs : null
  } catch {
    return null
  }
}

/** Espera síncrona breve (reintentos ante bloqueos pasajeros del antivirus o del indexador de Windows). */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export class ProductImageStore {
  readonly directory: string

  constructor(directory: string) {
    this.directory = resolve(directory)
  }

  /**
   * Ruta absoluta de una imagen guardada, o null si el nombre no es válido, el archivo no existe o no es
   * un archivo regular (un enlace simbólico o una carpeta con ese nombre se rechaza).
   */
  pathOf(fileName: string): string | null {
    if (!isProductImageFileName(fileName)) return null
    const full = resolve(this.directory, fileName)
    // Defensa en profundidad: el nombre ya es seguro, pero la ruta resuelta debe quedar justo dentro de la carpeta.
    if (dirname(full) !== this.directory || basename(full) !== fileName) return null
    try {
      const stat = lstatSync(full)
      return stat.isFile() ? full : null
    } catch {
      return null
    }
  }

  /**
   * Valida el archivo elegido y lo copia a la carpeta con un nombre UUID nuevo. Devuelve el nombre relativo.
   * El archivo de origen no se modifica.
   */
  importFrom(sourcePath: string): string {
    const declared = SOURCE_EXT[extname(sourcePath).toLowerCase()]
    if (!declared) throw invalid('Formato no permitido: usa una imagen PNG, JPG o WebP')

    let fd: number
    try {
      fd = openSync(sourcePath, 'r')
    } catch {
      throw invalid('No se pudo leer la imagen elegida')
    }
    let data: Buffer
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile()) throw invalid('La ruta elegida no es un archivo')
      if (stat.size === 0) throw invalid('La imagen está vacía')
      if (stat.size > PRODUCT_IMAGE_MAX_BYTES) throw invalid('La imagen supera el máximo de 5 MB')
      // Se lee como máximo el límite + 1 byte: si el archivo creció después del fstat, se detecta y rechaza.
      const buffer = Buffer.alloc(PRODUCT_IMAGE_MAX_BYTES + 1)
      let total = 0
      for (;;) {
        const read = readSync(fd, buffer, total, buffer.length - total, null)
        if (read === 0) break
        total += read
        if (total > PRODUCT_IMAGE_MAX_BYTES) throw invalid('La imagen supera el máximo de 5 MB')
      }
      if (total === 0) throw invalid('La imagen está vacía')
      data = buffer.subarray(0, total)
    } finally {
      closeSync(fd)
    }

    const actual = detectImageType(data)
    if (!actual) throw invalid('El archivo no es una imagen PNG, JPG o WebP válida')
    if (actual !== declared) throw invalid('El contenido de la imagen no coincide con su extensión')

    mkdirSync(this.directory, { recursive: true })
    const fileName = `${randomUUID()}.${actual}`
    const finalPath = join(this.directory, fileName)
    const partial = `${finalPath}.partial`
    try {
      // 'wx': nunca sobrescribe un archivo existente. Se escribe aparte y se renombra al final.
      writeFileSync(partial, data, { flag: 'wx' })
      renameSync(partial, finalPath)
    } catch (error) {
      this.unlinkQuietly(partial)
      throw error
    }
    return fileName
  }

  /**
   * Borra una imagen guardada. No falla si ya no existe ni si el nombre no es válido (no hace nada).
   * Reintenta brevemente ante EBUSY/EPERM pasajeros (antivirus de Windows); si aun así no se puede, lo
   * deja para la limpieza del siguiente arranque en lugar de interrumpir la operación del usuario.
   * Devuelve true si el archivo ya no está en disco.
   */
  remove(fileName: string | null | undefined): boolean {
    if (!fileName || !isProductImageFileName(fileName)) return true
    return this.unlinkQuietly(join(this.directory, fileName))
  }

  /**
   * Retira una imagen que deja de usarse (reemplazada o quitada): pasa a la cuarentena en lugar de borrarse,
   * para que restaurar un respaldo anterior la recupere al siguiente arranque. Si no se puede mover, se borra.
   * No falla si ya no existe ni si el nombre no es válido.
   */
  retire(fileName: string | null | undefined, now = Date.now()): void {
    if (!fileName || !isProductImageFileName(fileName)) return
    const from = join(this.directory, fileName)
    if (!existsSync(from)) return
    try {
      mkdirSync(this.quarantineDirectory, { recursive: true })
    } catch {
      this.unlinkQuietly(from)
      return
    }
    const held = join(this.quarantineDirectory, fileName)
    this.unlinkQuietly(held)
    if (!this.moveQuietly(from, held)) {
      this.unlinkQuietly(from)
      return
    }
    try {
      utimesSync(held, new Date(now), new Date(now))
    } catch {
      // Sin fecha nueva solo se borrará antes.
    }
  }

  /** Subcarpeta de cuarentena: imágenes sin referencia que aún pueden volver (p. ej. al restaurar un respaldo). */
  get quarantineDirectory(): string {
    return join(this.directory, QUARANTINE_DIR)
  }

  /**
   * Limpieza al arrancar. Los respaldos solo copian SQLite, así que una imagen sin referencia puede volver a
   * necesitarse si después se restaura otro respaldo. Por eso:
   * - las imágenes que ningún producto referencia pasan a la cuarentena (no se borran);
   * - las que están en cuarentena y vuelven a estar referenciadas regresan a la carpeta;
   * - las de cuarentena con más de `retentionDays` días se borran, igual que los restos `.partial`.
   * Solo toca archivos con el patrón de nombre propio. La cuarentena nunca se sirve por pos-media.
   */
  pruneOrphans(referenced: ReadonlySet<string>, now = Date.now(), retentionDays = QUARANTINE_DAYS): PruneResult {
    const result: PruneResult = { quarantined: [], restored: [], purged: [] }
    const quarantine = this.quarantineDirectory
    for (const name of listDir(quarantine)) {
      if (!isProductImageFileName(name)) continue
      const held = join(quarantine, name)
      if (referenced.has(name) && !existsSync(join(this.directory, name))) {
        if (this.moveQuietly(held, join(this.directory, name))) result.restored.push(name)
        continue
      }
      const age = statAge(held, now)
      if (age !== null && age > retentionDays * DAY_MS && this.unlinkQuietly(held)) result.purged.push(name)
    }
    for (const name of listDir(this.directory)) {
      const isPartial = name.endsWith('.partial') && isProductImageFileName(name.slice(0, -'.partial'.length))
      if (isPartial) {
        if (this.unlinkQuietly(join(this.directory, name))) result.purged.push(name)
        continue
      }
      if (!isProductImageFileName(name) || referenced.has(name)) continue
      mkdirSync(quarantine, { recursive: true })
      const held = join(quarantine, name)
      this.unlinkQuietly(held)
      if (this.moveQuietly(join(this.directory, name), held)) {
        // La antigüedad en cuarentena cuenta desde hoy, no desde que se eligió la imagen.
        try {
          utimesSync(held, new Date(now), new Date(now))
        } catch {
          // Sin fecha nueva se borrará antes; no es un error del arranque.
        }
        result.quarantined.push(name)
      }
    }
    return result
  }

  private moveQuietly(from: string, to: string): boolean {
    for (let attempt = 1; ; attempt++) {
      try {
        renameSync(from, to)
        return true
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (attempt >= 4 || (code !== 'EBUSY' && code !== 'EPERM')) return false
        pause(50 * attempt)
      }
    }
  }

  private unlinkQuietly(path: string): boolean {
    for (let attempt = 1; ; attempt++) {
      try {
        rmSync(path, { force: true })
        return true
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (attempt >= 4 || (code !== 'EBUSY' && code !== 'EPERM')) return false
        pause(50 * attempt)
      }
    }
  }
}

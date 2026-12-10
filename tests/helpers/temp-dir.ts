import { mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'

/**
 * TEST-003: carpetas temporales para pruebas con SQLite en archivo.
 *
 * En Windows (NTFS) un descriptor abierto impide borrar el archivo: `rmSync` lanza EPERM. En Linux
 * el borrado funciona aunque el archivo siga abierto, y la fuga pasaría inadvertida. Para que la
 * prueba falle igual en ambos sistemas, antes de borrar se revisan los descriptores del propio
 * proceso (`/proc/self/fd`) y se rechaza cualquiera que apunte dentro de la carpeta.
 */
export function makeTempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

/** Archivos dentro de `dir` que este proceso mantiene abiertos. Solo disponible en Linux. */
export function openFilesUnder(dir: string): string[] {
  if (process.platform !== 'linux') return []
  const root = realpathSync(dir) + sep
  const open: string[] = []
  for (const fd of readdirSync('/proc/self/fd')) {
    let target: string
    try {
      target = readlinkSync(`/proc/self/fd/${fd}`)
    } catch {
      continue // descriptor cerrado entre readdir y readlink
    }
    if (target.startsWith(root)) open.push(target)
  }
  return open
}

/**
 * Borra la carpeta temporal. Falla si queda algún descriptor abierto dentro (Linux) y, en Windows,
 * `rmSync` falla por sí mismo con EPERM. Los reintentos breves cubren bloqueos pasajeros del
 * antivirus o del indexador de Windows sobre un archivo recién cerrado; un descriptor que la prueba
 * dejó abierto no se libera durante esos reintentos (unos 1.5 s con espera creciente; `rmSync` bloquea
 * el hilo, así que nada puede cerrarlo mientras tanto), así que la fuga se sigue detectando.
 */
export function removeTempDir(dir: string): void {
  const open = openFilesUnder(dir)
  if (open.length > 0) {
    throw new Error(`Quedaron descriptores abiertos antes de borrar la carpeta temporal: ${open.join(', ')}`)
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

/**
 * Ejecuta una operación de archivo (renombrar, borrar) reintentando ante EBUSY/EPERM pasajeros del
 * antivirus de Windows (5 intentos, unos 1 s de espera creciente en total). La espera es síncrona: un
 * descriptor que siga abierto en este proceso no se libera durante ella y el error final se propaga.
 */
export function withFsRetries<T>(operation: () => T, attempts = 5): T {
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

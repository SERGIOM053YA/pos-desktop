import { existsSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { AppError } from './errors'

/**
 * Bloque 4A · escribe el libro exportado en la ruta que eligió el usuario en el diálogo nativo.
 * - Si el nombre no trae la extensión, se agrega; como el diálogo no pudo confirmar el reemplazo de ese otro
 *   nombre, un archivo existente con él no se sobrescribe en silencio: se pide elegir otro nombre.
 * - Un archivo abierto en Excel o de solo lectura (EBUSY/EPERM/EACCES en Windows) se informa con un mensaje claro.
 * Devuelve la ruta final escrita.
 */
export function writeExportFile(chosenPath: string, content: Buffer, extension = '.xlsx'): string {
  const appended = !chosenPath.toLowerCase().endsWith(extension)
  const target = appended ? `${chosenPath}${extension}` : chosenPath
  if (appended && existsSync(target)) {
    throw new AppError('CONFLICT', `Ya existe «${basename(target)}». Elige otro nombre, o escríbelo con ${extension} para reemplazarlo.`)
  }
  try {
    writeFileSync(target, content)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
      throw new AppError(
        'CONFLICT',
        `No se pudo guardar «${basename(target)}»: está abierto en otro programa (por ejemplo Excel) o es de solo lectura. Ciérralo e intenta de nuevo.`
      )
    }
    throw error
  }
  return target
}

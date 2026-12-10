import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Logger } from '../ipc/handler'

/**
 * Bitácora técnica en userData\logs\main.log. Nunca recibe contraseñas ni datos de entrada de
 * formularios: los handlers solo registran canal, código de error y la pila del error.
 */
export function createFileLogger(dir: string): Logger {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'main.log')
  const write = (level: string, message: string, error?: unknown) => {
    const detail = error instanceof Error ? ` | ${error.stack ?? error.message}` : ''
    const line = `${new Date().toISOString()} ${level} ${message}${detail}\n`
    try {
      appendFileSync(file, line, 'utf8')
    } catch {
      // Si el disco no permite escribir la bitácora, la aplicación sigue funcionando.
    }
    if (level === 'ERROR') console.error(line.trimEnd())
  }
  return {
    info: (message) => write('INFO', message),
    error: (message, error) => write('ERROR', message, error)
  }
}

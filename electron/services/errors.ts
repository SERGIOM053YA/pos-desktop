import type { ErrorCode } from '@shared/result'

/** Error de negocio con código estable; el handler IPC lo convierte en `{ ok: false, code, message }`. */
export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly fields?: Record<string, string>
  ) {
    super(message)
    this.name = 'AppError'
  }
}

export const notFound = (what: string) => new AppError('NOT_FOUND', `${what} no existe`)
export const forbidden = (message = 'No tienes permiso para realizar esta acción') =>
  new AppError('FORBIDDEN', message)
export const validation = (message: string, fields?: Record<string, string>) =>
  new AppError('VALIDATION', message, fields)

/** Reconoce violaciones de restricciones de SQLite lanzadas por better-sqlite3. */
export function sqliteConstraint(error: unknown): { kind: string; message: string } | null {
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code: unknown }).code === 'string') {
    const code = (error as { code: string }).code
    if (code.startsWith('SQLITE_CONSTRAINT')) {
      return { kind: code, message: (error as unknown as Error).message }
    }
  }
  return null
}

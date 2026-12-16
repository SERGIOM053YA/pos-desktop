import type { ErrorCode, Result } from '@shared/result'

export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly fields: Record<string, string> = {}
  ) {
    super(message)
  }
}

type SessionListener = (code: ErrorCode, message: string) => void
const listeners = new Set<SessionListener>()

/** La sesión puede terminar en Main (inactividad, usuario desactivado): la interfaz se entera aquí. */
export function onSessionLost(listener: SessionListener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

const licenseListeners = new Set<() => void>()

/** Bloque 4C: Main rechazó una escritura por licencia (LICENSE_READ_ONLY); el Shell refresca su aviso. */
export function onLicenseReadOnly(listener: () => void): () => void {
  licenseListeners.add(listener)
  return () => licenseListeners.delete(listener)
}

/** Desenvuelve `{ ok, data }`; si falla lanza ApiError con código y mensaje de negocio. */
export async function call<T>(request: Promise<Result<T>>): Promise<T> {
  const result = await request
  if (result.ok) return result.data
  if (result.code === 'SESSION_EXPIRED' || result.code === 'UNAUTHENTICATED' || result.code === 'PASSWORD_CHANGE_REQUIRED') {
    for (const l of listeners) l(result.code, result.message)
  }
  if (result.code === 'LICENSE_READ_ONLY') for (const l of licenseListeners) l()
  throw new ApiError(result.code, result.message, result.fields)
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message
  return 'Ocurrió un error inesperado'
}

export const api = () => window.pos

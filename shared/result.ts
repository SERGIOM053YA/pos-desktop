/**
 * Resultado uniforme de toda llamada IPC: la interfaz nunca recibe excepciones crudas.
 */
export const ERROR_CODES = [
  'VALIDATION',
  'NOT_FOUND',
  'CONFLICT',
  'FORBIDDEN',
  'UNAUTHENTICATED',
  'SESSION_EXPIRED',
  'PASSWORD_CHANGE_REQUIRED',
  'INVALID_CREDENTIALS',
  'ACCOUNT_LOCKED',
  'USER_INACTIVE',
  'SETUP_ALREADY_DONE',
  'SETUP_REQUIRED',
  'INSUFFICIENT_STOCK',
  'EXPIRED_BATCH',
  'BARCODE_TAKEN',
  'INTERNAL_CODE_TAKEN',
  'NO_OPEN_REGISTER',
  'AUTHORIZATION_REQUIRED',
  'PRINT_FAILED',
  'BACKUP_FAILED',
  // Bloque 4C
  'LICENSE_READ_ONLY',
  'LICENSE_INVALID',
  'CLOUD_FAILED',
  'INTERNAL'
] as const

export type ErrorCode = (typeof ERROR_CODES)[number]

export type Ok<T> = { ok: true; data: T }
export type Fail = { ok: false; code: ErrorCode; message: string; fields?: Record<string, string> }
export type Result<T> = Ok<T> | Fail

export const ok = <T>(data: T): Ok<T> => ({ ok: true, data })
export const fail = (code: ErrorCode, message: string, fields?: Record<string, string>): Fail =>
  fields ? { ok: false, code, message, fields } : { ok: false, code, message }

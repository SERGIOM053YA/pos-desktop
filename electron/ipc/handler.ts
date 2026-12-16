import { ZodError } from 'zod'
import { fail, ok, type Fail, type Result } from '@shared/result'
import type { TicketPrinter } from '../printing/ticket-printer'
import type { Services } from '../services'
import { AppError, sqliteConstraint } from '../services/errors'
import type { SessionManager } from '../session'
import { licensePolicy } from './license-policy'

/**
 * - public: no requiere sesión (asistente inicial, inicio de sesión, recuperación).
 * - session: requiere sesión vigente y que el usuario no tenga cambio de contraseña pendiente.
 * - session-any: requiere sesión vigente aunque deba cambiar la contraseña (cambiarla, cerrar sesión).
 */
export type Access = 'public' | 'session' | 'session-any'

export interface CallContext {
  /** null solo en canales públicos sin sesión. */
  userId: number | null
}

export interface HandlerDef {
  channel: string
  access: Access
  run(ctx: CallContext, input: unknown): unknown
}

export interface Logger {
  error(message: string, error?: unknown): void
  info(message: string): void
}

export interface IpcDeps {
  services: Services
  session: SessionManager
  logger: Logger
  /** Ausente en pruebas: la impresión real solo existe en Electron. */
  printer?: TicketPrinter
  /** Acciones del sistema que solo existen en Electron (diálogo de archivos, reinicio). */
  system?: SystemActions
}

export interface SystemActions {
  /** Diálogo nativo para elegir un archivo de respaldo; null si se canceló. */
  pickBackupFile(): Promise<string | null>
  /** Reinicia la aplicación tras restaurar (se llama después de responder). */
  restartAfterRestore(): void
  /** Diálogo «Guardar como» y escritura del archivo; devuelve la ruta o null si se canceló. */
  saveTextFile?(suggestedName: string, content: string): Promise<string | null>
  /** Bloque 4A: diálogo nativo para elegir una imagen PNG/JPG/WebP; null si se canceló. */
  pickImageFile?(): Promise<string | null>
  /** Bloque 4A: «Guardar como» de un libro de Excel (.xlsx); devuelve la ruta o null si se canceló. */
  saveExcelFile?(suggestedName: string, content: Buffer, options?: SaveExcelOptions): Promise<string | null>
}

/** Bloque 4B: título del diálogo y nombre de respaldo si el sugerido no es válido. */
export interface SaveExcelOptions {
  title: string
  fallbackName: string
}

/** Convierte cualquier error en un resultado uniforme sin filtrar detalles internos. */
export function toFail(error: unknown, logger: Logger, channel: string): Fail {
  if (error instanceof AppError) return fail(error.code, error.message, error.fields)
  if (error instanceof ZodError) {
    const fields: Record<string, string> = {}
    for (const issue of error.issues) {
      const key = issue.path.join('.') || '_'
      fields[key] ??= issue.message
    }
    const first = error.issues[0]
    return fail('VALIDATION', first ? first.message : 'Datos inválidos', fields)
  }
  const constraint = sqliteConstraint(error)
  if (constraint) {
    logger.error(`[${channel}] restricción de base de datos: ${constraint.kind}`)
    if (constraint.kind === 'SQLITE_CONSTRAINT_UNIQUE' || constraint.kind === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
      return fail('CONFLICT', 'El registro ya existe')
    }
    return fail('VALIDATION', 'Los datos no cumplen las reglas de la base de datos')
  }
  logger.error(`[${channel}] error no controlado`, error)
  return fail('INTERNAL', 'Ocurrió un error inesperado. La operación no se guardó.')
}

/**
 * Envuelve un handler: verifica sesión e inactividad, ejecuta y devuelve `{ ok, data } | { ok:false, code, message }`.
 * La validación de datos (Zod) y los permisos se aplican en los servicios, que es lo que llama aquí.
 */
export function createInvoker(deps: IpcDeps) {
  const { services, session, logger } = deps
  return (def: HandlerDef) =>
    async (input: unknown): Promise<Result<unknown>> => {
      try {
        let userId: number | null = null
        if (def.access !== 'public') {
          if (session.isIdle()) {
            const expired = session.end()
            if (expired !== null) services.auth.logout(expired, 'idle')
            return fail('SESSION_EXPIRED', 'La sesión se cerró por inactividad')
          }
          userId = session.peek()
          if (userId === null) return fail('UNAUTHENTICATED', 'Inicia sesión para continuar')
          const user = services.ctx.repos.users.findById(userId)
          if (!user || !user.isActive) {
            session.end()
            return fail('UNAUTHENTICATED', 'La sesión ya no es válida')
          }
          if (def.access === 'session' && user.mustChangePassword) {
            return fail('PASSWORD_CHANGE_REQUIRED', 'Debes cambiar tu contraseña antes de continuar')
          }
          session.touch()
        }
        // Bloque 4C: modo solo lectura aplicado en Main, antes de cualquier servicio (license-policy.ts).
        if (licensePolicy(def.channel) === 'write') services.license.assertWritable()
        const data = await def.run({ userId }, input)
        return ok(data === undefined ? null : data)
      } catch (error) {
        return toFail(error, logger, def.channel)
      }
    }
}

import type { DatabaseHandle, IntegrityReport } from './database/connection'
import { failedReport, verifyForeignKeysAfterMigration, verifyStartupIntegrity } from './database/startup'
import type { Logger } from './ipc/handler'

export interface BootstrapSteps {
  open(): DatabaseHandle
  migrate(handle: DatabaseHandle): void
  seed(handle: DatabaseHandle): void
  /** Registra servicios e IPC y abre la ventana. Solo se llama con una base íntegra. */
  launch(handle: DatabaseHandle): void
  /** Informa la falla y termina la aplicación. La base ya está cerrada cuando se llama. */
  abort(report: IntegrityReport): void
  logger: Logger
}

/**
 * Secuencia de arranque del Main Process, separada de Electron para poder probarla.
 * BE-001: si la base no se puede abrir o no pasa la verificación de integridad, no se migra, no se
 * siembra, no se registra IPC ni se abre la ventana: se cierra la base y se aborta.
 * BE-006: ninguna salida (aborto, excepción de cualquier paso, incluso del logger o de `abort`) deja
 * el descriptor de SQLite abierto; en Windows un descriptor huérfano bloquea el archivo.
 * Devuelve la base abierta, o null si se abortó.
 */
export function bootstrap(steps: BootstrapSteps): DatabaseHandle | null {
  let handle: DatabaseHandle
  try {
    handle = steps.open()
  } catch (error) {
    // openDatabase ya cerró su propio descriptor antes de lanzar (BE-006).
    return stop(steps, failedReport(error), error)
  }
  try {
    const integrity = verifyStartupIntegrity(handle)
    steps.logger.info(`Inicio: integrity_check=${integrity.integrity.join(',')}, fk_violations=${integrity.foreignKeyViolations}`)
    if (!integrity.ok) return stop(steps, integrity) // verifyStartupIntegrity ya cerró la base

    steps.migrate(handle)
    steps.seed(handle)
    const afterMigration = verifyForeignKeysAfterMigration(handle)
    if (!afterMigration.ok) return stop(steps, afterMigration) // ídem

    steps.launch(handle)
    return handle
  } catch (error) {
    // Un arranque a medias no deja la base abierta; el llamador informa y cierra la app.
    closeQuietly(steps, handle)
    throw error
  }
}

/** Cierra sin ocultar el error original del arranque (close es idempotente). */
function closeQuietly(steps: BootstrapSteps, handle: DatabaseHandle): void {
  try {
    handle.close()
  } catch (error) {
    steps.logger.error('No se pudo cerrar la base de datos durante el arranque', error)
  }
}

function stop(steps: BootstrapSteps, report: IntegrityReport, error?: unknown): null {
  steps.logger.error('Arranque detenido: la base de datos no se pudo abrir o no pasó la verificación de integridad', error)
  steps.abort(report)
  return null
}

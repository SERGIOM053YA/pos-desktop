import { checkIntegrity, type DatabaseHandle, type IntegrityReport } from './connection'

/**
 * BE-001: verificación de integridad previa a cualquier escritura del arranque.
 * Si la base está dañada se cierra de inmediato para que nadie siga escribiendo en ella;
 * el llamador debe detener el arranque sin registrar IPC ni abrir el POS.
 */
export function verifyStartupIntegrity(handle: DatabaseHandle): IntegrityReport {
  let report: IntegrityReport
  try {
    report = checkIntegrity(handle.sqlite)
  } catch (error) {
    // SQLITE_CORRUPT / SQLITE_NOTADB: el propio PRAGMA falla con archivos muy dañados.
    report = failedReport(error)
  }
  if (!report.ok) handle.close()
  return report
}

/**
 * Tras migrar y sembrar solo se repite `foreign_key_check` (barato): una migración que deje
 * referencias rotas también detiene el arranque. Cierra la base si falla.
 */
export function verifyForeignKeysAfterMigration(handle: DatabaseHandle): IntegrityReport {
  let report: IntegrityReport
  try {
    const violations = (handle.sqlite.pragma('foreign_key_check') as unknown[]).length
    report = { ok: violations === 0, integrity: ['ok'], foreignKeyViolations: violations }
  } catch (error) {
    report = failedReport(error)
  }
  if (!report.ok) handle.close()
  return report
}

/** Reporte para una base que ni siquiera se pudo abrir o consultar. */
export function failedReport(error: unknown): IntegrityReport {
  return { ok: false, integrity: [error instanceof Error ? error.message : String(error)], foreignKeyViolations: 0 }
}

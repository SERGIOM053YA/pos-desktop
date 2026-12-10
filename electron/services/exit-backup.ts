import type { Logger } from '../ipc/handler'
import type { BackupService } from './backup.service'

/**
 * Respaldo al cerrar la aplicación (RF-014). Nunca lanza: un respaldo fallido o lento no debe impedir
 * que la aplicación se cierre. Devuelve 'ok', 'skipped', 'failed' o 'timeout'.
 */
export async function runExitBackup(
  backups: Pick<BackupService, 'createOnExit'>,
  userId: number | null,
  timeoutMs: number,
  logger: Logger
): Promise<'ok' | 'skipped' | 'failed' | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
  })
  try {
    const outcome = await Promise.race([
      backups.createOnExit(userId).then((dto) => (dto ? ('ok' as const) : ('skipped' as const))),
      timeout
    ])
    if (outcome === 'timeout') logger.error(`Respaldo al cerrar: se excedieron ${Math.round(timeoutMs / 1000)} s; se cierra sin esperar`)
    else if (outcome === 'ok') logger.info('Respaldo al cerrar completado')
    return outcome
  } catch (error) {
    logger.error('Respaldo al cerrar falló', error)
    return 'failed'
  } finally {
    clearTimeout(timer)
  }
}

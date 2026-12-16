import type { BackupDto } from '@shared/types'
import type { Logger } from '../ipc/handler'
import type { BackupService } from './backup.service'

/**
 * Bloque 4C: subida a la nube tras el respaldo al cerrar. Recibe una señal que se cancela al agotarse el
 * tiempo restante; puede lanzar (el error solo se registra).
 */
export type AfterExitBackup = (backup: BackupDto, signal: AbortSignal) => Promise<unknown>

/**
 * Respaldo al cerrar la aplicación (RF-014). Nunca lanza: un respaldo fallido o lento no debe impedir
 * que la aplicación se cierre. Devuelve 'ok', 'skipped', 'failed' o 'timeout'.
 * 'timeout' solo significa que el respaldo local (sqlite.backup) no terminó: si lo que se agotó fue la
 * subida a la nube (Bloque 4C), la subida se cancela y se devuelve 'ok', porque la base ya se puede cerrar.
 */
export async function runExitBackup(
  backups: Pick<BackupService, 'createOnExit'>,
  userId: number | null,
  timeoutMs: number,
  logger: Logger,
  afterBackup?: AfterExitBackup
): Promise<'ok' | 'skipped' | 'failed' | 'timeout'> {
  const deadline = Date.now() + timeoutMs
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
  })
  let dto: BackupDto | null = null
  try {
    const outcome = await Promise.race([
      backups.createOnExit(userId).then((created) => {
        dto = created
        return created ? ('ok' as const) : ('skipped' as const)
      }),
      timeout
    ])
    if (outcome === 'timeout') logger.error(`Respaldo al cerrar: se excedieron ${Math.round(timeoutMs / 1000)} s; se cierra sin esperar`)
    else if (outcome === 'ok') logger.info('Respaldo al cerrar completado')
    if (outcome !== 'ok' || !dto || !afterBackup) return outcome
    clearTimeout(timer)
    await uploadWithin(afterBackup, dto, deadline - Date.now(), logger)
    return outcome
  } catch (error) {
    logger.error('Respaldo al cerrar falló', error)
    return 'failed'
  } finally {
    clearTimeout(timer)
  }
}

/** Corre la subida con el tiempo que queda; al agotarse la cancela y sigue (nunca cuelga el cierre). */
async function uploadWithin(afterBackup: AfterExitBackup, dto: BackupDto, remainingMs: number, logger: Logger): Promise<void> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const budget = Math.max(0, remainingMs)
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), budget)
  })
  try {
    const result = await Promise.race([afterBackup(dto, controller.signal).then(() => 'done' as const), timeout])
    if (result === 'timeout') {
      controller.abort()
      logger.error('Respaldo en la nube al cerrar: se agotó el tiempo; se cierra sin esperar')
    }
  } catch (error) {
    logger.error('Respaldo en la nube al cerrar falló', error instanceof Error ? error.message : String(error))
  } finally {
    clearTimeout(timer)
  }
}

import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import { authHandlers } from './auth.ipc'
import { backupHandlers } from './backups.ipc'
import { catalogHandlers } from './catalog.ipc'
import { cloudHandlers } from './cloud.ipc'
import { createInvoker, type HandlerDef, type IpcDeps } from './handler'
import { inventoryHandlers } from './inventory.ipc'
import { reportHandlers } from './reports.ipc'
import { salesHandlers } from './sales.ipc'
import { userHandlers } from './users.ipc'

export function allHandlers(deps: IpcDeps): HandlerDef[] {
  return [
    ...authHandlers(deps),
    ...userHandlers(deps),
    ...catalogHandlers(deps),
    ...inventoryHandlers(deps),
    ...salesHandlers(deps),
    ...backupHandlers(deps),
    ...reportHandlers(deps),
    ...cloudHandlers(deps)
  ]
}

/**
 * Registra los canales en ipcMain. `isTrustedSender` rechaza llamadas que no vengan de la
 * ventana principal de la aplicación (por ejemplo, un frame o una ventana inesperada).
 */
export function registerIpc(ipcMain: IpcMain, deps: IpcDeps, isTrustedSender: (event: IpcMainInvokeEvent) => boolean): void {
  const invoke = createInvoker(deps)
  const seen = new Set<string>()
  for (const def of allHandlers(deps)) {
    if (seen.has(def.channel)) throw new Error(`Canal IPC duplicado: ${def.channel}`)
    seen.add(def.channel)
    const run = invoke(def)
    ipcMain.handle(def.channel, (event, input: unknown) => {
      if (!isTrustedSender(event)) {
        deps.logger.error(`[${def.channel}] llamada rechazada de un origen no confiable`)
        return { ok: false, code: 'FORBIDDEN', message: 'Origen no permitido' }
      }
      return run(input)
    })
  }
}

import { IPC } from '@shared/ipc'
import type { HandlerDef, IpcDeps } from './handler'

/** Respaldos y restauración (RF-014). */
export function backupHandlers({ services, system }: IpcDeps): HandlerDef[] {
  const { backups, access } = services
  return [
    { channel: IPC.backups.status, access: 'session', run: (c) => backups.status(c.userId!) },
    { channel: IPC.backups.list, access: 'session', run: (c) => backups.list(c.userId!) },
    { channel: IPC.backups.create, access: 'session', run: (c) => backups.createManual(c.userId!) },
    { channel: IPC.backups.inspect, access: 'session', run: (c, i) => backups.inspect(c.userId!, i) },
    {
      channel: IPC.backups.pickFile,
      access: 'session',
      run: async (c) => {
        access.require(c.userId!, 'backups.restore')
        return system?.pickBackupFile ? system.pickBackupFile() : null
      }
    },
    {
      channel: IPC.backups.restore,
      access: 'session',
      run: async (c, i) => {
        const result = await backups.restore(c.userId!, i)
        // La base ya está cerrada: se reinicia para verificar integridad y aplicar migraciones.
        system?.restartAfterRestore()
        return result
      }
    }
  ]
}

import { IPC } from '@shared/ipc'
import type { HandlerDef, IpcDeps } from './handler'

/** Respaldos y restauración (RF-014). */
export function backupHandlers({ services, system, session }: IpcDeps): HandlerDef[] {
  const { backups } = services
  // SEC-S3-001: los archivos externos aprobados no sobreviven a la sesión (cierre, inactividad, usuario
  // desactivado u otro inicio de sesión).
  session.onEnd((userId) => backups.forgetApprovedFiles(userId))
  return [
    { channel: IPC.backups.status, access: 'session', run: (c) => backups.status(c.userId!) },
    { channel: IPC.backups.list, access: 'session', run: (c) => backups.list(c.userId!) },
    {
      channel: IPC.backups.create,
      access: 'session',
      run: async (c) => {
        const backup = await backups.createManual(c.userId!)
        // Bloque 4C: subida automática en segundo plano (no se espera; un error queda en el historial).
        services.cloud.afterManualBackup(backup, c.userId!)
        return backup
      }
    },
    { channel: IPC.backups.inspect, access: 'session', run: (c, i) => backups.inspect(c.userId!, i) },
    {
      channel: IPC.backups.pickFile,
      access: 'session',
      // SEC-S3-001: el archivo elegido en el diálogo nativo queda aprobado en Main para este usuario;
      // inspect/restore rechazan cualquier otra ruta externa.
      run: (c) => backups.pickExternalFile(c.userId!, async () => (system?.pickBackupFile ? system.pickBackupFile() : null))
    },
    {
      channel: IPC.backups.restore,
      access: 'session',
      run: async (c, i) => {
        try {
          const result = await backups.restore(c.userId!, i)
          // La base ya está cerrada: se reinicia para verificar integridad y aplicar migraciones.
          system?.restartAfterRestore()
          return result
        } catch (error) {
          // BE-S3-002: si la conexión ya se cerró (falló el reemplazo del archivo), la app no puede seguir
          // operando: se reinicia y vuelve a abrir la base anterior, que quedó intacta.
          if (backups.isRestored()) system?.restartAfterRestore()
          throw error
        }
      }
    }
  ]
}

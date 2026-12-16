import { win32 } from 'node:path'
import { IPC } from '@shared/ipc'
import { AppError } from '../services/errors'
import type { HandlerDef, IpcDeps } from './handler'

/** Nombre del archivo con separadores de Windows o POSIX (el diálogo devuelve rutas de Windows). */
const basename = (path: string) => win32.basename(path)

/** Reportes (RF-012), auditoría (RF-013) y exportación a CSV. */
export function reportHandlers({ services, system }: IpcDeps): HandlerDef[] {
  const { reports, auditView } = services
  return [
    { channel: IPC.reports.sales, access: 'session', run: (c, i) => reports.sales(c.userId!, i) },
    { channel: IPC.audit.list, access: 'session', run: (c, i) => auditView.list(c.userId!, i) },
    { channel: IPC.audit.filters, access: 'session', run: (c) => auditView.filterOptions(c.userId!) },
    {
      channel: IPC.reports.saveCsv,
      access: 'session',
      run: async (c, i) => {
        const data = auditView.authorizeExport(c.userId!, i)
        if (!system?.saveTextFile) throw new AppError('CONFLICT', 'Guardar archivos no está disponible')
        const path = await system.saveTextFile(data.suggestedName, data.content)
        if (path === null) return null
        auditView.logExport(c.userId!, data.report, basename(path), Buffer.byteLength(data.content, 'utf8'))
        return path
      }
    }
  ]
}

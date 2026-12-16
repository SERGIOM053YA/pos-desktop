import { win32 } from 'node:path'
import { IPC } from '@shared/ipc'
import { AppError } from '../services/errors'
import type { HandlerDef, IpcDeps } from './handler'

/** Nombre del archivo sin carpeta. La app es para Windows: se separa por «\\» y «/» en cualquier sistema. */
const fileName = (path: string): string => win32.basename(path)

/** Reportes (RF-012), auditoría (RF-013) y exportación a CSV. */
export function reportHandlers({ services, system }: IpcDeps): HandlerDef[] {
  const { reports, auditView, reportExport } = services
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
        auditView.logExport(c.userId!, data.report, fileName(path), Buffer.byteLength(data.content, 'utf8'))
        return path
      }
    },
    // Bloque 4B · permisos y Zod en ReportService (reports.own fijado al usuario; inventario con su permiso).
    { channel: IPC.reports.salesDetail, access: 'session', run: (c, i) => reports.salesDetail(c.userId!, i) },
    { channel: IPC.reports.inventory, access: 'session', run: (c, i) => reports.inventory(c.userId!, i) },
    {
      channel: IPC.reports.exportExcel,
      access: 'session',
      run: async (c, i) => {
        // El libro se arma primero: valida la entrada y los permisos antes de abrir el diálogo.
        const workbook = await reportExport.build(c.userId!, i)
        if (!system?.saveExcelFile) throw new AppError('CONFLICT', 'Guardar archivos no está disponible')
        const path = await system.saveExcelFile(workbook.suggestedName, workbook.buffer, {
          title: 'Exportar reporte a Excel',
          fallbackName: 'reporte'
        })
        if (path === null) return null
        reportExport.logExport(c.userId!, workbook, fileName(path))
        return path
      }
    }
  ]
}

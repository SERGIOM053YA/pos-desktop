import { BrowserWindow, type WebContents } from 'electron'
import type { TicketPageSize } from '@shared/ticket-html'
import type { PrinterDto } from '@shared/types'
import { PRINT_TIMEOUT_MS, runWithTimeout } from './print-timeout'

export interface PrintOptions {
  /** Bloque 4A: tamaño de página (Carta o rollo de 58/80 mm). Sin él decide el controlador. */
  pageSize?: TicketPageSize
}

export interface TicketPrinter {
  /** Imprime el documento. Sin `printerName`, Windows muestra su diálogo de impresión. */
  print(html: string, printerName: string | null, options?: PrintOptions): Promise<void>
  list(): Promise<PrinterDto[]>
}

/**
 * Impresión de tickets (RNF-006: térmicas de 58/80 mm y convencionales) con una ventana oculta,
 * sin preload, sin JavaScript y en sandbox. Bloque 4A: el tamaño de página sale de la configuración
 * (`ticket.paper_size`): rollo de 58/80 mm sin márgenes o Carta con los márgenes del controlador.
 */
export function createTicketPrinter(getMainContents: () => WebContents | null): TicketPrinter {
  return {
    async list() {
      const contents = getMainContents()
      if (!contents) return []
      const printers = await contents.getPrintersAsync()
      return printers.map((p) => ({ name: p.name, displayName: p.displayName || p.name }))
    },

    async print(html, printerName, options = {}) {
      const win = new BrowserWindow({
        show: false,
        width: 400,
        height: 800,
        webPreferences: {
          javascript: false,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          devTools: false
        }
      })
      try {
        await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
        const letter = options.pageSize === 'Letter'
        // BE-002: si el controlador o el spooler no responden, se rechaza a los 20 s y el
        // `finally` destruye la ventana oculta igualmente.
        await runWithTimeout((resolve, reject) => {
          win.webContents.print(
            {
              silent: printerName !== null,
              deviceName: printerName ?? undefined,
              printBackground: false,
              margins: { marginType: letter ? 'default' : 'none' },
              ...(options.pageSize ? { pageSize: options.pageSize } : {})
            },
            (success, failureReason) => {
              // Cancelar el diálogo no es un error de la venta.
              if (success || failureReason === 'Print job canceled' || failureReason === 'cancelled') resolve()
              else reject(new Error(`No se pudo imprimir: ${failureReason}`))
            }
          )
        }, PRINT_TIMEOUT_MS)
      } finally {
        if (!win.isDestroyed()) win.destroy()
      }
    }
  }
}

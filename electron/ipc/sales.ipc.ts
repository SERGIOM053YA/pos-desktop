import { IPC } from '@shared/ipc'
import { renderTicketBody, renderTicketDocument, ticketPageSize } from '@shared/ticket-html'
import { AppError } from '../services/errors'
import type { HandlerDef, IpcDeps } from './handler'

/** Caja, ventas, pagos y tickets. */
export function salesHandlers({ services, printer, logger }: IpcDeps): HandlerDef[] {
  const { cash, sales, refunds, payments, tickets, settings } = services
  return [
    { channel: IPC.cash.current, access: 'session', run: (c) => cash.current(c.userId!) },
    { channel: IPC.cash.open, access: 'session', run: (c, i) => cash.open(c.userId!, i) },
    { channel: IPC.cash.movement, access: 'session', run: (c, i) => cash.addMovement(c.userId!, i) },
    { channel: IPC.cash.summary, access: 'session', run: (c, i) => cash.summary(c.userId!, i) },
    {
      channel: IPC.cash.close,
      access: 'session',
      run: (c, i) => {
        const summary = cash.close(c.userId!, i)
        // Bloque 4C: respaldo y subida a la nube en segundo plano; el corte no espera a la red.
        services.cloud.afterCashClose(c.userId!)
        return summary
      }
    },
    { channel: IPC.cash.list, access: 'session', run: (c, i) => cash.list(c.userId!, i) },

    { channel: IPC.sales.complete, access: 'session', run: (c, i) => sales.complete(c.userId!, i) },
    { channel: IPC.sales.hold, access: 'session', run: (c, i) => sales.hold(c.userId!, i) },
    { channel: IPC.sales.held, access: 'session', run: (c) => sales.listHeld(c.userId!) },
    { channel: IPC.sales.discardHeld, access: 'session', run: (c, i) => sales.discardHeld(c.userId!, i) },
    { channel: IPC.sales.get, access: 'session', run: (c, i) => sales.get(c.userId!, i) },
    { channel: IPC.sales.list, access: 'session', run: (c, i) => sales.list(c.userId!, i) },
    { channel: IPC.sales.collectBalance, access: 'session', run: (c, i) => sales.collectBalance(c.userId!, i) },
    { channel: IPC.sales.findByFolio, access: 'session', run: (c, i) => refunds.findByFolio(c.userId!, i) },
    { channel: IPC.sales.cancel, access: 'session', run: (c, i) => refunds.cancel(c.userId!, i) },
    { channel: IPC.sales.refund, access: 'session', run: (c, i) => refunds.refund(c.userId!, i) },
    { channel: IPC.sales.refunds, access: 'session', run: (c, i) => refunds.list(c.userId!, i) },

    { channel: IPC.payments.pending, access: 'session', run: (c) => payments.pending(c.userId!) },
    { channel: IPC.payments.verify, access: 'session', run: (c, i) => payments.verify(c.userId!, i) },

    {
      channel: IPC.tickets.preview,
      access: 'session',
      run: (c, i) => {
        const ticket = tickets.build(c.userId!, i, false)
        return { ticket, html: renderTicketBody(ticket) }
      }
    },
    {
      channel: IPC.tickets.print,
      access: 'session',
      run: async (c, i) => {
        const reprint = Boolean((i as { reprint?: unknown } | null)?.reprint)
        const ticket = tickets.build(c.userId!, i, reprint)
        if (!printer) throw new AppError('PRINT_FAILED', 'La impresión no está disponible')
        try {
          await printer.print(renderTicketDocument(ticket), settings.get('ticket.printer_name'), { pageSize: ticketPageSize(ticket) })
        } catch (error) {
          logger.error(`[${IPC.tickets.print}] ${ticket.folio}`, error)
          throw new AppError(
            'PRINT_FAILED',
            'No se pudo imprimir el ticket. La venta sí quedó registrada; revisa la impresora y reimprime.'
          )
        }
        return null
      }
    },
    {
      channel: IPC.tickets.printers,
      access: 'session',
      run: async (c) => {
        services.access.actor(c.userId!)
        return printer ? printer.list() : []
      }
    }
  ]
}

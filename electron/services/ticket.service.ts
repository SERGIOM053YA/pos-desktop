import { formatMoney } from '@shared/money'
import { saleIdSchema } from '@shared/schemas'
import { widthForPaper } from '@shared/settings'
import type { SaleDto, TicketData } from '@shared/types'
import { fromBaseQty, type BaseUnit } from '@shared/units'
import type { AccessService } from './access.service'
import type { AuditService } from './audit.service'
import { AppError, forbidden } from './errors'
import { canSeeSale, SALE_VIEW_PERMISSIONS, type SalesService } from './sales.service'
import type { SettingsService } from './settings.service'

/** Unidad comercial con la que se imprime la cantidad y el precio. */
const COMMERCIAL_LABEL: Record<BaseUnit, string> = { piece: 'pza', g: 'kg', ml: 'l' }

const TRANSFER_STATUS: Record<string, string> = {
  confirmed: 'confirmada',
  pending: 'pendiente',
  rejected: 'rechazada'
}

export function formatLocalDateTime(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('es-MX', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date(iso))
}

/**
 * Datos del ticket (RF-016). El ticket no es comprobante fiscal. Fecha y hora en la zona del negocio (RNF-008).
 */
export class TicketService {
  constructor(
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly sales: SalesService
  ) {}

  /** Construye el ticket de una venta confirmada. `reprint` deja constancia en auditoría. */
  build(actorId: number, input: unknown, reprint: boolean): TicketData {
    const { saleId } = saleIdSchema.parse(input)
    const actor = this.access.requireAny(actorId, SALE_VIEW_PERMISSIONS)
    const sale = this.sales.saleDto(saleId)
    if (!canSeeSale(actor, sale)) {
      throw forbidden('Solo puedes imprimir tickets de tus ventas')
    }
    if (sale.status === 'held' || !sale.folio) throw new AppError('CONFLICT', 'La venta en espera no tiene ticket')
    if (reprint) {
      this.audit.log({
        userId: actor.userId,
        action: 'sale.ticket_reprinted',
        module: 'sales',
        entity: 'sales',
        entityId: sale.id,
        newData: { folio: sale.folio }
      })
    }
    return this.toTicket(sale, reprint)
  }

  toTicket(sale: SaleDto, reprint: boolean): TicketData {
    const info = this.settings.get('business.info')
    const tz = this.settings.get('app.timezone')
    const cashPayments = sale.payments.filter((p) => p.method === 'cash')
    const received = cashPayments.reduce((s, p) => s + (p.receivedAmount ?? 0), 0)
    const paperSize = this.settings.get('ticket.paper_size')
    return {
      widthMm: widthForPaper(paperSize),
      paperSize,
      business: {
        name: info.name || 'POS Desktop',
        address: info.address,
        phone: info.phone,
        taxId: info.taxId,
        footer: info.ticketFooter
      },
      folio: sale.folio!,
      dateText: formatLocalDateTime(sale.completedAt ?? sale.createdAt, tz),
      cashier: sale.userName,
      lines: sale.lines.map((l) => {
        const unit = COMMERCIAL_LABEL[l.baseUnit]
        return {
          name: l.productName,
          qtyText: `${fromBaseQty(l.qty, l.factor)} ${unit}`,
          unitPriceText: `${formatMoney(l.unitPrice)}/${unit}`,
          priceType: l.priceType,
          discount: l.discountAmount,
          total: l.lineTotal
        }
      }),
      subtotal: sale.subtotal,
      discountTotal: sale.discountTotal,
      total: sale.total,
      payments: sale.payments.map((p) => ({
        label: p.method === 'cash' ? 'Efectivo' : `Transferencia (${TRANSFER_STATUS[p.status] ?? p.status})`,
        amount: p.amount,
        detail: p.method === 'transfer' ? `Ref. ${p.bankReference ?? ''}` : null
      })),
      cashReceived: cashPayments.length > 0 ? received : null,
      change: cashPayments.reduce((s, p) => s + (p.changeAmount ?? 0), 0),
      balanceDue: sale.balanceDue,
      isReprint: reprint,
      status: sale.status
    }
  }
}

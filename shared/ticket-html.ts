import { formatMoney } from './money'
import type { TicketData } from './types'

/** Escapa texto para HTML. Todo dato del ticket pasa por aquí (nombres de producto, datos del negocio). */
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

const e = escapeHtml

/**
 * Cuerpo del ticket con estilos bajo `.pos-ticket`. Lo usan la vista previa de la interfaz y la
 * impresión en el Main Process, así que lo impreso y lo visto son idénticos.
 */
export function renderTicketBody(t: TicketData): string {
  const rows = t.lines
    .map(
      (l) => `
      <div class="pt-item">
        <div class="pt-name">${e(l.name)}${l.priceType === 'wholesale' ? ' <span class="pt-tag">MAY</span>' : ''}</div>
        <div class="pt-row"><span>${e(l.qtyText)} × ${e(l.unitPriceText)}</span><span>${e(formatMoney(l.total + l.discount))}</span></div>
        ${l.discount > 0 ? `<div class="pt-row pt-muted"><span>Descuento</span><span>-${e(formatMoney(l.discount))}</span></div>` : ''}
      </div>`
    )
    .join('')
  const payments = t.payments
    .map(
      (p) => `
      <div class="pt-row"><span>${e(p.label)}</span><span>${e(formatMoney(p.amount))}</span></div>
      ${p.detail ? `<div class="pt-row pt-muted"><span>${e(p.detail)}</span><span></span></div>` : ''}`
    )
    .join('')
  const header = [t.business.address, t.business.phone ? `Tel. ${t.business.phone}` : '', t.business.taxId ? `RFC ${t.business.taxId}` : '']
    .filter(Boolean)
    .map((x) => `<div>${e(x)}</div>`)
    .join('')
  return `
  <div class="pos-ticket pt-w${t.widthMm}">
    <div class="pt-center">
      <div class="pt-title">${e(t.business.name)}</div>
      ${header}
    </div>
    <div class="pt-sep"></div>
    <div class="pt-row"><span>Folio</span><span>${e(t.folio)}</span></div>
    <div class="pt-row"><span>Fecha</span><span>${e(t.dateText)}</span></div>
    <div class="pt-row"><span>Atendió</span><span>${e(t.cashier)}</span></div>
    ${t.isReprint ? '<div class="pt-center pt-strong">REIMPRESIÓN</div>' : ''}
    ${t.status === 'cancelled' ? '<div class="pt-center pt-strong">VENTA CANCELADA</div>' : ''}
    <div class="pt-sep"></div>
    ${rows}
    <div class="pt-sep"></div>
    <div class="pt-row"><span>Subtotal</span><span>${e(formatMoney(t.subtotal))}</span></div>
    ${t.discountTotal > 0 ? `<div class="pt-row"><span>Descuentos</span><span>-${e(formatMoney(t.discountTotal))}</span></div>` : ''}
    <div class="pt-row pt-total"><span>TOTAL</span><span>${e(formatMoney(t.total))}</span></div>
    <div class="pt-sep"></div>
    ${payments}
    ${t.cashReceived !== null ? `<div class="pt-row"><span>Recibido</span><span>${e(formatMoney(t.cashReceived))}</span></div>` : ''}
    ${t.cashReceived !== null ? `<div class="pt-row pt-strong"><span>Cambio</span><span>${e(formatMoney(t.change))}</span></div>` : ''}
    ${t.balanceDue > 0 ? `<div class="pt-row pt-strong"><span>Saldo pendiente</span><span>${e(formatMoney(t.balanceDue))}</span></div>` : ''}
    <div class="pt-sep"></div>
    <div class="pt-center">Precios con IVA incluido.</div>
    <div class="pt-center">Este ticket no es un comprobante fiscal.</div>
    ${t.business.footer ? `<div class="pt-center pt-footer">${e(t.business.footer)}</div>` : ''}
  </div>`
}

export const TICKET_CSS = `
.pos-ticket{font-family:'Consolas','Courier New',monospace;color:#000;background:#fff;line-height:1.3;box-sizing:border-box}
.pos-ticket.pt-w80{width:72mm;font-size:11.5px;padding:2mm}
.pos-ticket.pt-w58{width:48mm;font-size:9.5px;padding:1mm}
.pos-ticket .pt-center{text-align:center}
.pos-ticket .pt-title{font-size:1.3em;font-weight:700;margin-bottom:2px}
.pos-ticket .pt-row{display:flex;justify-content:space-between;gap:6px}
.pos-ticket .pt-row span:last-child{text-align:right;white-space:nowrap}
.pos-ticket .pt-item{margin:3px 0}
.pos-ticket .pt-name{font-weight:600;word-break:break-word}
.pos-ticket .pt-tag{font-size:.8em;border:1px solid #000;padding:0 2px}
.pos-ticket .pt-muted{color:#333}
.pos-ticket .pt-strong{font-weight:700}
.pos-ticket .pt-total{font-weight:700;font-size:1.25em;margin-top:2px}
.pos-ticket .pt-sep{border-top:1px dashed #000;margin:4px 0}
.pos-ticket .pt-footer{margin-top:4px}
`

/** Documento completo para imprimir desde una ventana oculta. */
export function renderTicketDocument(t: TicketData): string {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Ticket ${e(t.folio)}</title>
<style>@page{margin:0}html,body{margin:0;padding:0;background:#fff}${TICKET_CSS}</style></head>
<body>${renderTicketBody(t)}</body></html>`
}

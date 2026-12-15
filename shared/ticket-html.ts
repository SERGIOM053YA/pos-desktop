import { formatMoney } from './money'
import type { TicketData, TicketPaperSize } from './types'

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

/** Bloque 4A: papel del ticket; los datos anteriores sin `paperSize` se deducen de `widthMm`. */
export function ticketPaper(t: Pick<TicketData, 'widthMm' | 'paperSize'>): TicketPaperSize {
  if (t.paperSize === '58mm' || t.paperSize === '80mm' || t.paperSize === 'letter') return t.paperSize
  return t.widthMm === 58 ? '58mm' : '80mm'
}

/** Clases por papel. `pt-w58`/`pt-w80` se conservan para los estilos y pruebas existentes. */
const PAPER_CLASS: Record<TicketPaperSize, string> = { '58mm': 'pt-w58 pt-p58', '80mm': 'pt-w80 pt-p80', letter: 'pt-letter' }

/** Ancho visible del ticket por papel (lo usa también la vista previa). */
export const TICKET_CONTENT_WIDTH: Record<TicketPaperSize, string> = { '58mm': '48mm', '80mm': '72mm', letter: '190mm' }

const lineTotal = (l: TicketData['lines'][number]) => formatMoney(l.total + l.discount)

/** Rollo térmico: cada artículo en dos renglones (nombre; cantidad × precio e importe). */
function rollItems(t: TicketData): string {
  return t.lines
    .map(
      (l) => `
      <div class="pt-item">
        <div class="pt-name">${e(l.name)}${l.priceType === 'wholesale' ? ' <span class="pt-tag">MAY</span>' : ''}</div>
        <div class="pt-row"><span>${e(l.qtyText)} × ${e(l.unitPriceText)}</span><span class="pt-amt">${e(lineTotal(l))}</span></div>
        ${l.discount > 0 ? `<div class="pt-row pt-muted"><span>Descuento</span><span class="pt-amt">-${e(formatMoney(l.discount))}</span></div>` : ''}
      </div>`
    )
    .join('')
}

/** Carta: tabla con columnas Producto, Cantidad, Precio unitario e Importe. */
function letterItems(t: TicketData): string {
  const rows = t.lines
    .map(
      (l) => `
        <tr>
          <td class="pt-name">${e(l.name)}${l.priceType === 'wholesale' ? ' <span class="pt-tag">MAY</span>' : ''}${
            l.discount > 0 ? `<div class="pt-muted">Descuento -${e(formatMoney(l.discount))}</div>` : ''
          }</td>
          <td class="pt-num">${e(l.qtyText)}</td>
          <td class="pt-num">${e(l.unitPriceText)}</td>
          <td class="pt-num">${e(lineTotal(l))}</td>
        </tr>`
    )
    .join('')
  return `
    <table class="pt-table">
      <thead><tr><th>Producto</th><th class="pt-num">Cantidad</th><th class="pt-num">Precio</th><th class="pt-num">Importe</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`
}

/**
 * Cuerpo del ticket con estilos bajo `.pos-ticket`. Lo usan la vista previa de la interfaz y la
 * impresión en el Main Process, así que lo impreso y lo visto son idénticos.
 */
export function renderTicketBody(t: TicketData): string {
  const paper = ticketPaper(t)
  const payments = t.payments
    .map(
      (p) => `
      <div class="pt-row"><span>${e(p.label)}</span><span class="pt-amt">${e(formatMoney(p.amount))}</span></div>
      ${p.detail ? `<div class="pt-row pt-muted"><span>${e(p.detail)}</span><span></span></div>` : ''}`
    )
    .join('')
  const header = [t.business.address, t.business.phone ? `Tel. ${t.business.phone}` : '', t.business.taxId ? `RFC ${t.business.taxId}` : '']
    .filter(Boolean)
    .map((x) => `<div>${e(x)}</div>`)
    .join('')
  return `
  <div class="pos-ticket ${PAPER_CLASS[paper]}" data-paper="${paper}">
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
    ${paper === 'letter' ? letterItems(t) : rollItems(t)}
    <div class="pt-sep"></div>
    <div class="pt-totals">
      <div class="pt-row"><span>Subtotal</span><span class="pt-amt">${e(formatMoney(t.subtotal))}</span></div>
      ${t.discountTotal > 0 ? `<div class="pt-row"><span>Descuentos</span><span class="pt-amt">-${e(formatMoney(t.discountTotal))}</span></div>` : ''}
      <div class="pt-row pt-total"><span>TOTAL</span><span class="pt-amt">${e(formatMoney(t.total))}</span></div>
      <div class="pt-sep"></div>
      ${payments}
      ${t.cashReceived !== null ? `<div class="pt-row"><span>Recibido</span><span class="pt-amt">${e(formatMoney(t.cashReceived))}</span></div>` : ''}
      ${t.cashReceived !== null ? `<div class="pt-row pt-strong"><span>Cambio</span><span class="pt-amt">${e(formatMoney(t.change))}</span></div>` : ''}
      ${t.balanceDue > 0 ? `<div class="pt-row pt-strong"><span>Saldo pendiente</span><span class="pt-amt">${e(formatMoney(t.balanceDue))}</span></div>` : ''}
    </div>
    <div class="pt-sep"></div>
    <div class="pt-center">Precios con IVA incluido.</div>
    <div class="pt-center">Este ticket no es un comprobante fiscal.</div>
    ${t.business.footer ? `<div class="pt-center pt-footer">${e(t.business.footer)}</div>` : ''}
  </div>`
}

/*
 * 58 mm: letra compacta y todo texto puede partirse (overflow-wrap:anywhere) para que nada se corte ni se
 * salga del rollo. Solo los importes (`.pt-amt`, a lo sumo ~16 caracteres) no se parten y, si no caben junto
 * a la etiqueta, bajan de renglón; los textos capturados (cajero, folio, nombres) sí se parten.
 * 80 mm: formato estándar. Carta: tipografía proporcional, tabla con columnas y totales alineados a la derecha.
 */
export const TICKET_CSS = `
.pos-ticket{font-family:'Consolas','Courier New',monospace;color:#000;background:#fff;line-height:1.3;box-sizing:border-box;overflow-wrap:anywhere}
.pos-ticket *{box-sizing:border-box;max-width:100%}
.pos-ticket.pt-w80{width:72mm;font-size:11.5px;padding:2mm}
.pos-ticket.pt-w58{width:48mm;font-size:9.5px;padding:1mm}
.pos-ticket .pt-center{text-align:center}
.pos-ticket .pt-title{font-size:1.3em;font-weight:700;margin-bottom:2px}
.pos-ticket .pt-row{display:flex;flex-wrap:wrap;justify-content:space-between;column-gap:6px}
.pos-ticket .pt-row span:first-child{min-width:0}
.pos-ticket .pt-row span:last-child{text-align:right;margin-left:auto;min-width:0}
.pos-ticket .pt-amt{white-space:nowrap;flex-shrink:0}
.pos-ticket .pt-item{margin:3px 0}
.pos-ticket .pt-name{font-weight:600;word-break:break-word}
.pos-ticket .pt-tag{font-size:.8em;border:1px solid #000;padding:0 2px}
.pos-ticket .pt-muted{color:#333}
.pos-ticket .pt-strong{font-weight:700}
.pos-ticket .pt-total{font-weight:700;font-size:1.25em;margin-top:2px}
.pos-ticket .pt-sep{border-top:1px dashed #000;margin:4px 0}
.pos-ticket .pt-footer{margin-top:4px}
.pos-ticket.pt-p58{line-height:1.25}
.pos-ticket.pt-p58 .pt-title{font-size:1.15em}
.pos-ticket.pt-p58 .pt-row{flex-wrap:wrap;column-gap:3px;row-gap:0}
.pos-ticket.pt-p58 .pt-total{font-size:1.15em}
.pos-ticket.pt-p58 .pt-sep{margin:3px 0}
.pos-ticket.pt-letter{width:190mm;font-family:'Segoe UI',Arial,Helvetica,sans-serif;font-size:13px;line-height:1.45;padding:6mm 8mm}
.pos-ticket.pt-letter .pt-title{font-size:1.7em;margin-bottom:4px}
.pos-ticket.pt-letter .pt-sep{border-top:1px solid #999;margin:8px 0}
.pos-ticket.pt-letter .pt-table{width:100%;border-collapse:collapse;table-layout:fixed}
.pos-ticket.pt-letter .pt-table th{text-align:left;font-size:.85em;text-transform:uppercase;letter-spacing:.04em;border-bottom:1px solid #000;padding:4px 6px}
.pos-ticket.pt-letter .pt-table td{padding:5px 6px;border-bottom:1px solid #ddd;vertical-align:top}
.pos-ticket.pt-letter .pt-table th:first-child,.pos-ticket.pt-letter .pt-table td:first-child{width:52%}
.pos-ticket.pt-letter .pt-num{text-align:right;white-space:nowrap}
.pos-ticket.pt-letter .pt-totals{width:75mm;margin-left:auto}
.pos-ticket.pt-letter .pt-total{font-size:1.35em}
`

/** Documento completo para imprimir desde una ventana oculta. */
export function renderTicketDocument(t: TicketData): string {
  const page = ticketPaper(t) === 'letter' ? '@page{size:letter;margin:12mm}' : '@page{margin:0}'
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Ticket ${e(t.folio)}</title>
<style>${page}html,body{margin:0;padding:0;background:#fff}${TICKET_CSS}</style></head>
<body>${renderTicketBody(t)}</body></html>`
}

/** Tamaño de página para `webContents.print`: Carta, o un rollo con ancho real y largo estimado (micras). */
export type TicketPageSize = 'Letter' | { width: number; height: number }

/**
 * Caracteres por renglón usados para estimar (fuente monoespaciada del ticket). Caben ~29 y ~40; se cuenta con menos
 * porque el corte por palabras desperdicia el final de cada renglón (nombres con palabras largas).
 */
const ROLL_CHARS: Record<'58mm' | '80mm', number> = { '58mm': 26, '80mm': 34 }

/**
 * Renglones aproximados que ocupa el ticket en un rollo (encabezado, artículos, totales y pie). Cuenta los
 * textos largos que se parten y, en 58 mm, los renglones «etiqueta + importe» que bajan a un segundo renglón.
 */
function rollRows(t: TicketData, paper: '58mm' | '80mm'): number {
  const cpl = ROLL_CHARS[paper]
  const lines = (text: string | null | undefined) => (text ? Math.max(1, Math.ceil(text.length / cpl)) : 0)
  // «Etiqueta + importe»: si no caben juntos, el valor baja a su propio renglón (y puede partirse, p. ej. el cajero).
  const pair = (label: string, value: string) => (label.length + value.length + 2 > cpl ? lines(label) + lines(value) : 1)
  const header = lines(t.business.name) + lines(t.business.address) + (t.business.phone ? 1 : 0) + (t.business.taxId ? 1 : 0)
  const meta = pair('Folio', t.folio) + pair('Fecha', t.dateText) + pair('Atendió', t.cashier) + (t.isReprint ? 1 : 0) + (t.status === 'cancelled' ? 1 : 0)
  const items = t.lines.reduce(
    (n, l) => n + lines(l.name) + pair(`${l.qtyText} × ${l.unitPriceText}`, formatMoney(l.total + l.discount)) + (l.discount > 0 ? 1 : 0),
    0
  )
  const totals =
    2 + (t.discountTotal > 0 ? 1 : 0) + t.payments.reduce((n, p) => n + 1 + lines(p.detail), 0) + (t.cashReceived !== null ? 2 : 0) + (t.balanceDue > 0 ? 1 : 0)
  const footer = 2 + lines(t.business.footer)
  return header + meta + items + totals + footer + 5
}

/**
 * Bloque 4A: `pageSize` de impresión. En rollo el largo se estima contando los renglones que se parten y con una
 * holgura corta: suficiente para que el controlador no corte el ticket en dos páginas, sin avanzar papel de más.
 */
export function ticketPageSize(t: TicketData): TicketPageSize {
  const paper = ticketPaper(t)
  if (paper === 'letter') return 'Letter'
  const widthMm = paper === '58mm' ? 58 : 80
  // Alto real de renglón: 9.5 px × 1.25 ≈ 3.15 mm (58) y 11.5 px × 1.3 ≈ 3.95 mm (80); se deja ~14 % de holgura más 15 mm fijos.
  const rowMm = paper === '58mm' ? 3.6 : 4.5
  const heightMm = Math.max(60, Math.ceil(rollRows(t, paper) * rowMm + 15))
  return { width: widthMm * 1000, height: heightMm * 1000 }
}

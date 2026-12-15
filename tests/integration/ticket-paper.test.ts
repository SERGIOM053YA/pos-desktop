import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IPC } from '@shared/ipc'
import { DEFAULT_SETTINGS, paperForWidth, settingsSchemas, widthForPaper } from '@shared/settings'
import { renderTicketBody, renderTicketDocument, TICKET_CONTENT_WIDTH, TICKET_CSS, ticketPageSize, ticketPaper } from '@shared/ticket-html'
import type { Result } from '@shared/result'
import type { TicketData } from '@shared/types'
import { allHandlers } from '../../electron/ipc'
import { createInvoker, type IpcDeps, type Logger } from '../../electron/ipc/handler'
import type { PrintOptions, TicketPrinter } from '../../electron/printing/ticket-printer'
import { SessionManager } from '../../electron/session'
import { syncTicketPaper } from '../../electron/services/settings.service'
import { auditActions, createTestApp, SUPERADMIN, type TestApp, unitId } from '../helpers/test-app'

/** Bloque 4A · tamaño de papel del ticket (58 mm, 80 mm, Carta). */

const LONG = 'Detergente líquido multiusos aroma lavanda presentación familiar ahorradora 5 litros'
const ticket = (over: Partial<TicketData> = {}): TicketData =>
  ({
    folio: 'V-000042',
    dateText: '10/12/2026 09:30',
    cashier: 'Ana',
    widthMm: 80,
    isReprint: false,
    status: 'completed',
    business: { name: 'Abarrotes Sergio', address: 'Av. Juárez 1', phone: '5555555555', taxId: '', footer: 'Gracias' },
    lines: [
      { name: LONG, qtyText: '1 pza', unitPriceText: '$1,234,567.89', total: 123456789, discount: 0, priceType: 'retail' },
      { name: 'Jabón', qtyText: '2 pza', unitPriceText: '$25.00', total: 4500, discount: 500, priceType: 'wholesale' }
    ],
    subtotal: 123461789,
    discountTotal: 500,
    total: 123461289,
    payments: [{ label: 'Efectivo', amount: 123461289, detail: null }],
    cashReceived: 123461289,
    change: 0,
    balanceDue: 0,
    ...over
  }) as TicketData

describe('ajuste ticket.paper_size', () => {
  it('esquema, valor por defecto y equivalencias con el ancho', () => {
    expect(DEFAULT_SETTINGS['ticket.paper_size']).toBe('80mm')
    for (const ok of ['58mm', '80mm', 'letter']) expect(settingsSchemas['ticket.paper_size'].safeParse(ok).success).toBe(true)
    for (const bad of ['A4', '58', 'carta', 80, null]) expect(settingsSchemas['ticket.paper_size'].safeParse(bad).success).toBe(false)
    expect([widthForPaper('58mm'), widthForPaper('80mm'), widthForPaper('letter')]).toEqual([58, 80, 80])
    expect([paperForWidth(58), paperForWidth(80)]).toEqual(['58mm', '80mm'])
  })

  it('syncTicketPaper: el papel fija el ancho; solo el ancho (cliente anterior) mueve el papel si ya estaba guardado', () => {
    const run = (values: Array<[string, unknown]>, current: '58mm' | '80mm' | 'letter', stored: boolean) => {
      const parsed = [...values] as Parameters<typeof syncTicketPaper>[0]
      const derived = syncTicketPaper(parsed, current, stored)
      return { values: Object.fromEntries(parsed), derived: [...derived] }
    }
    expect(run([['ticket.paper_size', 'letter']], '80mm', true)).toEqual({
      values: { 'ticket.paper_size': 'letter', 'ticket.width_mm': 80 },
      derived: ['ticket.width_mm']
    })
    expect(run([['ticket.paper_size', '58mm'], ['ticket.width_mm', 80]], '80mm', true)).toEqual({
      values: { 'ticket.paper_size': '58mm', 'ticket.width_mm': 58 },
      derived: []
    })
    expect(run([['ticket.width_mm', 58]], '80mm', true)).toEqual({
      values: { 'ticket.width_mm': 58, 'ticket.paper_size': '58mm' },
      derived: ['ticket.paper_size']
    })
    expect(run([['ticket.width_mm', 80]], 'letter', true).values['ticket.paper_size']).toBe('letter')
    expect(run([['ticket.width_mm', 58]], 'letter', true).values['ticket.paper_size']).toBe('58mm')
    expect(run([['ticket.width_mm', 58]], '80mm', false)).toEqual({ values: { 'ticket.width_mm': 58 }, derived: [] })
    expect(run([['auth.lock_minutes', 15]], '80mm', true).derived).toEqual([])
  })

  describe('SettingsService', () => {
    let app: TestApp
    beforeEach(async () => {
      app = await createTestApp()
    })
    afterEach(() => app.close())

    it('guardar el papel actualiza ancho y ticket; se audita una vez por clave enviada', () => {
      const s = app.services.settings
      expect(s.getAll()['ticket.paper_size']).toBe('80mm')
      const before = auditActions(app).length
      const saved = s.update(app.superadminId, { 'ticket.paper_size': 'letter' })
      expect(saved).toMatchObject({ 'ticket.paper_size': 'letter', 'ticket.width_mm': 80 })
      expect(auditActions(app).slice(before)).toEqual(['settings.updated'])
      s.update(app.superadminId, { 'ticket.paper_size': '58mm' })
      expect(s.getAll()).toMatchObject({ 'ticket.paper_size': '58mm', 'ticket.width_mm': 58 })
      expect(() => s.update(app.superadminId, { 'ticket.paper_size': 'A4' })).toThrow(expect.objectContaining({ code: 'VALIDATION' }))
    })

    it('base anterior sin la fila ticket.paper_size: se deduce del ancho guardado', () => {
      app.handle.sqlite.prepare("DELETE FROM app_settings WHERE key = 'ticket.paper_size'").run()
      app.handle.sqlite.prepare(`UPDATE app_settings SET value = '58' WHERE key = 'ticket.width_mm'`).run()
      expect(app.services.settings.get('ticket.paper_size')).toBe('58mm')
      app.services.settings.update(app.superadminId, { 'ticket.width_mm': 80 })
      expect(app.services.settings.get('ticket.paper_size')).toBe('80mm')
    })
  })
})

describe('HTML del ticket por papel', () => {
  it('ticketPaper deduce el papel de datos anteriores sin paperSize', () => {
    expect(ticketPaper({ widthMm: 58 })).toBe('58mm')
    expect(ticketPaper({ widthMm: 80 })).toBe('80mm')
    expect(ticketPaper({ widthMm: 80, paperSize: 'letter' })).toBe('letter')
    expect(ticketPaper({ widthMm: 80, paperSize: 'xx' as never })).toBe('80mm')
  })

  it('58 mm: rollo compacto de 48 mm, renglones que pueden partirse y texto que nunca se corta', () => {
    const html = renderTicketBody(ticket({ widthMm: 58, paperSize: '58mm' }))
    expect(html).toContain('class="pos-ticket pt-w58 pt-p58" data-paper="58mm"')
    expect(html).toContain(LONG) // completo, sin recortar
    expect(html).not.toContain('<table')
    expect(TICKET_CSS).toContain('.pos-ticket.pt-w58{width:48mm;font-size:9.5px;padding:1mm}')
    expect(TICKET_CSS).toContain('.pos-ticket.pt-p58 .pt-row{flex-wrap:wrap')
    expect(TICKET_CSS).toMatch(/\.pos-ticket\{[^}]*overflow-wrap:anywhere/)
    expect(TICKET_CSS).toMatch(/\.pos-ticket \*\{[^}]*max-width:100%/)
    expect(TICKET_CSS).not.toMatch(/text-overflow:ellipsis|overflow:hidden/)
    expect(TICKET_CONTENT_WIDTH['58mm']).toBe('48mm')
  })

  it('ronda 2: solo los importes son irrompibles; cajero, folio y fecha largos se parten en 58 y 80 mm', () => {
    // Las únicas reglas con nowrap son la de importes (.pt-amt) y la de columnas numéricas de Carta (.pt-num).
    const nowrapRules = TICKET_CSS.split('\n').filter((r) => r.includes('nowrap'))
    expect(nowrapRules).toEqual(['.pos-ticket .pt-amt{white-space:nowrap;flex-shrink:0}', '.pos-ticket.pt-letter .pt-num{text-align:right;white-space:nowrap}'])
    // Todo renglón etiqueta/valor puede bajar el valor al siguiente renglón.
    expect(TICKET_CSS).toContain('.pos-ticket .pt-row{display:flex;flex-wrap:wrap;')
    const cashier = 'María Guadalupe Hernández Rodríguez de la Santísima Trinidad Pérez López'
    for (const paperSize of ['58mm', '80mm'] as const) {
      const html = renderTicketBody(ticket({ paperSize, cashier, folio: 'V-'.padEnd(40, '9') }))
      expect(html).toContain(`<span>Atendió</span><span>${cashier}</span>`)
      expect(html).toContain(`<span>Folio</span><span>V-${'9'.repeat(38)}</span>`)
      // Cada texto marcado como importe es corto: cabe aun en 58 mm (~33 caracteres por renglón).
      for (const m of html.matchAll(/<span class="pt-amt">([^<]*)<\/span>/g)) expect(m[1]!.length).toBeLessThanOrEqual(18)
    }
  })

  it('80 mm: formato estándar de 72 mm', () => {
    const html = renderTicketBody(ticket())
    expect(html).toContain('class="pos-ticket pt-w80 pt-p80" data-paper="80mm"')
    expect(TICKET_CSS).toContain('.pos-ticket.pt-w80{width:72mm;font-size:11.5px;padding:2mm}')
    expect(TICKET_CONTENT_WIDTH['80mm']).toBe('72mm')
  })

  it('Carta: tabla con columnas, totales a la derecha y @page carta', () => {
    const t = ticket({ paperSize: 'letter' })
    const html = renderTicketBody(t)
    expect(html).toContain('class="pos-ticket pt-letter" data-paper="letter"')
    expect(html).toContain('<th>Producto</th><th class="pt-num">Cantidad</th><th class="pt-num">Precio</th><th class="pt-num">Importe</th>')
    expect(html).toContain('<span class="pt-tag">MAY</span>')
    expect(html).toContain('Descuento -$5.00')
    expect(html).toContain('class="pt-totals"')
    const doc = renderTicketDocument(t)
    expect(doc).toContain('@page{size:letter;margin:12mm}')
    expect(renderTicketDocument(ticket())).toContain('@page{margin:0}')
    expect(TICKET_CSS).toContain('.pos-ticket.pt-letter{width:190mm')
  })

  it('los datos se escapan en los tres formatos', () => {
    for (const paperSize of ['58mm', '80mm', 'letter'] as const) {
      const html = renderTicketBody(
        ticket({ paperSize, lines: [{ name: '<img src=x onerror=alert(1)>', qtyText: '1', unitPriceText: '$1', total: 100, discount: 0, priceType: 'retail' }] as never })
      )
      expect(html).not.toContain('<img')
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    }
  })

  it('ticketPageSize: Carta o rollo de 58/80 mm en micras con largo suficiente', () => {
    expect(ticketPageSize(ticket({ paperSize: 'letter' }))).toBe('Letter')
    const p58 = ticketPageSize(ticket({ widthMm: 58, paperSize: '58mm' }))
    const p80 = ticketPageSize(ticket())
    expect(p58).toMatchObject({ width: 58_000 })
    expect(p80).toMatchObject({ width: 80_000 })
    const h58 = (p58 as { height: number }).height
    const h80 = (p80 as { height: number }).height
    expect(h58).toBeGreaterThanOrEqual(60_000)
    expect(h80).toBeGreaterThanOrEqual(60_000)
    // Un nombre muy largo se parte en más renglones en 58 mm que en 80 mm: el largo estimado lo refleja.
    const longName = { ...ticket().lines[0]!, name: 'x'.repeat(300) }
    const grow = (paperSize: '58mm' | '80mm') =>
      (ticketPageSize(ticket({ paperSize, lines: [longName] })) as { height: number }).height -
      (ticketPageSize(ticket({ paperSize, lines: [{ ...longName, name: 'x' }] })) as { height: number }).height
    expect(grow('58mm')).toBeGreaterThan(grow('80mm'))
    // Holgura: al menos 3.5 mm por renglón de 58 mm (la letra de 9.5 px con interlineado 1.25 ocupa ~3.1 mm).
    expect(grow('58mm')).toBeGreaterThanOrEqual(Math.ceil(300 / 26 - 1) * 3_500)
    // Ronda 3: «cantidad × precio» + importe que no caben en un renglón de 58 mm bajan a otro, y un cajero larguísimo
    // se parte en varios: el largo estimado crece en ambos casos.
    const pairGrow = (patch: Partial<TicketData>) =>
      (ticketPageSize(ticket({ paperSize: '58mm', widthMm: 58, ...patch })) as { height: number }).height - h58
    expect(pairGrow({ lines: [{ ...ticket().lines[0]!, qtyText: '1,234.567 kg', unitPriceText: '$1,234,567.89' }, ...ticket().lines.slice(1)] })).toBeGreaterThan(0)
    expect(pairGrow({ cashier: 'M'.repeat(120) })).toBeGreaterThanOrEqual(4 * 3_600)
    // Más artículos, más largo.
    const many = ticket({ lines: Array.from({ length: 40 }, () => ticket().lines[1]!) })
    expect((ticketPageSize(many) as { height: number }).height).toBeGreaterThan(h80)
    const tiny = ticket({ lines: [], payments: [], cashReceived: null, business: { name: 'X', address: '', phone: '', taxId: '', footer: '' } })
    // Ronda 3: sin avanzar papel de más. Medido en Edge: un ticket de 1 artículo ocupa ~57 mm (58) y ~70 mm (80);
    // la estimación queda por encima, pero cerca (antes se estimaban 204 mm).
    const tiny58 = (ticketPageSize({ ...tiny, paperSize: '58mm', widthMm: 58 }) as { height: number }).height
    const tiny80 = (ticketPageSize(tiny) as { height: number }).height
    expect(tiny58).toBeGreaterThanOrEqual(60_000)
    expect(tiny58).toBeLessThanOrEqual(90_000)
    expect(tiny80).toBeGreaterThanOrEqual(70_000)
    expect(tiny80).toBeLessThanOrEqual(110_000)
  })
})

describe('tickets:print envía el pageSize según la configuración', () => {
  let app: TestApp
  beforeEach(async () => {
    app = await createTestApp()
  })
  afterEach(() => app.close())

  it('58 mm, 80 mm y Carta', async () => {
    const printed: Array<{ html: string; printer: string | null; options: PrintOptions | undefined }> = []
    const printer: TicketPrinter = {
      print: async (html, name, options) => {
        printed.push({ html, printer: name, options })
      },
      list: async () => []
    }
    const logger: Logger = { info: () => {}, error: () => {} }
    const deps: IpcDeps = { services: app.services, session: new SessionManager(app.clock, () => 30), logger, printer }
    const invoke = createInvoker(deps)
    const handlers = new Map(allHandlers(deps).map((d) => [d.channel, invoke(d)]))
    const call = async <T,>(channel: string, input?: unknown) => (await handlers.get(channel)!(input)) as Result<T>
    await call(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })

    const s = app.services
    const id = s.products.create(app.superadminId, { name: 'Jabón', unitId: unitId(app, 'pza'), salePrice: 2500 }).id
    s.inventory.receive(app.superadminId, { items: [{ productId: id, qty: 10, unitCost: 1500 }] })
    s.cash.open(app.superadminId, { openingAmount: 0 })
    const { sale } = await s.sales.complete(app.superadminId, { lines: [{ productId: id, qty: 1 }], payments: { cashReceived: 2500, transfers: [] } })

    for (const [paper, expected] of [
      ['58mm', { width: 58_000 }],
      ['80mm', { width: 80_000 }],
      ['letter', 'Letter']
    ] as const) {
      s.settings.update(app.superadminId, { 'ticket.paper_size': paper })
      expect(await call(IPC.tickets.print, { saleId: sale.id })).toMatchObject({ ok: true })
      const last = printed.at(-1)!
      if (typeof expected === 'string') expect(last.options?.pageSize).toBe(expected)
      else expect(last.options?.pageSize).toMatchObject(expected)
      expect(last.html).toContain(`data-paper="${paper}"`)
      const preview = (await call<{ html: string }>(IPC.tickets.preview, { saleId: sale.id })) as { ok: true; data: { html: string } }
      expect(preview.data.html).toContain(`data-paper="${paper}"`)
    }
  })
})

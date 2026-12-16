// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { renderTicketBody } from '@shared/ticket-html'
import type { TicketData } from '@shared/types'
import { TicketPreview, ticketPreviewDocument } from '@/components/TicketPreview'

/** Pieza 5: la vista previa del ticket no inyecta estilos en la interfaz principal. */

afterEach(cleanup)

const TICKET = {
  folio: 'V-000042',
  dateText: '10/12/2026 09:30',
  cashier: 'Ana <b>',
  widthMm: 80,
  isReprint: false,
  status: 'completed',
  business: { name: 'Abarrotes Sergio', address: null, phone: null, taxId: null, footer: null },
  lines: [{ name: 'Refresco <script>alert(1)</script>', qtyText: '1 pza', unitPriceText: '$20.00', total: 2000, discount: 0, priceType: 'retail' }],
  subtotal: 2000,
  discountTotal: 0,
  total: 2000,
  payments: [{ label: 'Efectivo', amount: 2000, detail: null }],
  cashReceived: 5000,
  change: 3000,
  balanceDue: 0
} as unknown as TicketData

describe('TicketPreview aislado', () => {
  it('pinta el ticket en un iframe sin scripts y sin <style> en el documento principal', () => {
    const html = renderTicketBody(TICKET)
    const { container } = render(<TicketPreview html={html} />)
    const frame = container.querySelector('iframe')!
    expect(frame).toBeTruthy()
    expect(frame.getAttribute('title')).toBe('Vista previa del ticket')
    // Sin allow-scripts: ningún script del documento se ejecuta.
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin')
    const srcdoc = frame.getAttribute('srcdoc')!
    expect(srcdoc).toContain('V-000042')
    expect(srcdoc).toContain('.pos-ticket')
    expect(srcdoc).toContain("default-src 'none'")
    // Los datos llegan escapados desde renderTicketBody.
    expect(srcdoc).not.toContain('<script>')
    // Nada de la hoja del ticket se filtra a la página.
    expect(document.querySelectorAll('style').length).toBe(0)
    expect(document.styleSheets.length).toBe(0)
    expect(container.querySelector('.pos-ticket')).toBeNull()
  })

  it('el documento aislado incluye CSP propia y la hoja del ticket', () => {
    const doc = ticketPreviewDocument('<div class="pos-ticket pt-w58">x</div>')
    expect(doc.startsWith('<!DOCTYPE html>')).toBe(true)
    expect(doc).toContain('Content-Security-Policy')
    expect(doc).toContain('.pos-ticket.pt-w58')
  })

  it('UX-4A-001: en Carta el iframe no baja de 190 mm y el contenedor se desplaza en horizontal', () => {
    const letter = render(<TicketPreview html={'<div class="pos-ticket pt-letter" data-paper="letter">x</div>'} />)
    const scroll = letter.getByTestId('ticket-preview-scroll')
    expect(scroll.className).toContain('overflow-x-auto')
    expect(scroll.className).not.toContain('justify-center')
    const frame = letter.container.querySelector('iframe')!
    expect(frame.style.minWidth).toBe('190mm')
    expect(frame.style.width).toBe('190mm')
    expect(frame.className).not.toContain('max-w-full')
    letter.unmount()

    // En rollo térmico se conserva el ajuste al ancho disponible.
    const roll = render(<TicketPreview html={'<div class="pos-ticket pt-w80" data-paper="80mm">x</div>'} />)
    const rollFrame = roll.container.querySelector('iframe')!
    expect(rollFrame.style.minWidth).toBe('')
    expect(rollFrame.className).toContain('max-w-full')
  })
})

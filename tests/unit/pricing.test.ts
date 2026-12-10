import { describe, expect, it } from 'vitest'
import {
  discountValue,
  distributeProportionally,
  exceedsDiscountLimit,
  planPayments,
  priceCart,
  PricingError
} from '@shared/pricing'
import { escapeHtml, renderTicketBody } from '@shared/ticket-html'
import type { TicketData } from '@shared/types'

describe('discountValue', () => {
  it('sin descuento es cero', () => {
    expect(discountValue(10000, null)).toBe(0)
    expect(discountValue(10000, undefined)).toBe(0)
  })
  it('importe fijo y porcentaje con redondeo medio hacia arriba', () => {
    expect(discountValue(10000, { kind: 'amount', value: 1500 })).toBe(1500)
    expect(discountValue(10000, { kind: 'percent', value: 1000 })).toBe(1000)
    // 333 × 5 % = 16.65 → 17
    expect(discountValue(333, { kind: 'percent', value: 500 })).toBe(17)
    expect(discountValue(10000, { kind: 'percent', value: 10000 })).toBe(10000)
  })
  it('rechaza descuentos mayores que la base, negativos o de más de 100 %', () => {
    expect(() => discountValue(1000, { kind: 'amount', value: 1001 })).toThrow(PricingError)
    expect(() => discountValue(1000, { kind: 'amount', value: -1 })).toThrow(PricingError)
    expect(() => discountValue(1000, { kind: 'percent', value: 10001 })).toThrow(PricingError)
    expect(() => discountValue(1000, { kind: 'amount', value: 1.5 })).toThrow()
  })
})

describe('distributeProportionally', () => {
  it('reparte exacto con residuo mayor y la suma cuadra', () => {
    expect(distributeProportionally(100, [100, 100, 100])).toEqual([34, 33, 33])
    expect(distributeProportionally(10, [700, 300])).toEqual([7, 3])
    const shares = distributeProportionally(999, [12345, 6789, 1])
    expect(shares.reduce((s, x) => s + x, 0)).toBe(999)
  })
  it('nunca asigna más que el peso de la línea', () => {
    const shares = distributeProportionally(3, [1, 1, 1])
    expect(shares).toEqual([1, 1, 1])
    expect(distributeProportionally(5, [0, 5])).toEqual([0, 5])
  })
  it('cero se reparte como ceros; más que el total es error', () => {
    expect(distributeProportionally(0, [5, 5])).toEqual([0, 0])
    expect(() => distributeProportionally(11, [5, 5])).toThrow(PricingError)
  })
  it('importes grandes sin desbordar (BigInt)', () => {
    const shares = distributeProportionally(900_000_000, [999_999_999, 1])
    expect(shares.reduce((s, x) => s + x, 0)).toBe(900_000_000)
  })
})

describe('priceCart (RF-008, RF-009)', () => {
  it('ejemplo de la especificación: 350 g de jamón a $180/kg = $63.00', () => {
    const cart = priceCart([{ qty: 350, unitPrice: 18000, factor: 1000 }])
    expect(cart.total).toBe(6300)
    expect(cart.subtotal).toBe(6300)
    expect(cart.discountTotal).toBe(0)
  })
  it('redondea una vez por línea', () => {
    // 333 g × $10.01/kg = 333.33 ¢ → 333; 10 g × $0.50/kg = 0.5 ¢ → 1
    const cart = priceCart([
      { qty: 333, unitPrice: 1001, factor: 1000 },
      { qty: 10, unitPrice: 50, factor: 1000 }
    ])
    expect(cart.lines.map((l) => l.gross)).toEqual([333, 1])
  })
  it('descuentos de línea y de venta: total = Σ netos y cada línea guarda su parte', () => {
    const cart = priceCart(
      [
        { qty: 2, unitPrice: 5000, factor: 1, discount: { kind: 'amount', value: 1000 } },
        { qty: 1, unitPrice: 3000, factor: 1 }
      ],
      { kind: 'percent', value: 1000 }
    )
    // netos 9000 y 3000; 10 % de 12000 = 1200 → 900 y 300
    expect(cart.subtotal).toBe(13000)
    expect(cart.saleDiscount).toBe(1200)
    expect(cart.lines.map((l) => l.saleDiscountShare)).toEqual([900, 300])
    expect(cart.lines.map((l) => l.lineTotal)).toEqual([8100, 2700])
    expect(cart.discountTotal).toBe(2200)
    expect(cart.total).toBe(10800)
    expect(cart.lines.reduce((s, l) => s + l.lineTotal, 0)).toBe(cart.total)
  })
  it('venta al 100 % de descuento deja total cero', () => {
    const cart = priceCart([{ qty: 1, unitPrice: 999, factor: 1 }], { kind: 'percent', value: 10000 })
    expect(cart.total).toBe(0)
  })
  it('precio cero es válido (producto de regalo)', () => {
    expect(priceCart([{ qty: 3, unitPrice: 0, factor: 1 }]).total).toBe(0)
  })
})

describe('exceedsDiscountLimit (RN-023)', () => {
  it('compara exacto en puntos base', () => {
    expect(exceedsDiscountLimit(500, 10000, 500)).toBe(false)
    expect(exceedsDiscountLimit(501, 10000, 500)).toBe(true)
    expect(exceedsDiscountLimit(0, 10000, 0)).toBe(false)
    expect(exceedsDiscountLimit(1, 10000, 0)).toBe(true)
    expect(exceedsDiscountLimit(1, 0, 10000)).toBe(true)
  })
})

describe('planPayments (RF-010, RN-021)', () => {
  it('efectivo: cobrado = total, cambio = recibido − total', () => {
    expect(planPayments(10800, { cashReceived: 20000, transfers: [] })).toEqual({
      cashAmount: 10800,
      cashReceived: 20000,
      change: 9200,
      transferTotal: 0
    })
  })
  it('efectivo exacto, sin cambio', () => {
    expect(planPayments(500, { cashReceived: 500, transfers: [] }).change).toBe(0)
  })
  it('combinado: transferencia + efectivo por el resto', () => {
    const plan = planPayments(10000, { cashReceived: 5000, transfers: [6000] })
    expect(plan).toEqual({ cashAmount: 4000, cashReceived: 5000, change: 1000, transferTotal: 6000 })
  })
  it('solo transferencias exactas', () => {
    expect(planPayments(10000, { cashReceived: null, transfers: [4000, 6000] }).cashAmount).toBe(0)
  })
  it('rechaza pagos insuficientes, transferencias de más y efectivo sobrante', () => {
    expect(() => planPayments(10000, { cashReceived: 9999, transfers: [] })).toThrow('no cubre')
    expect(() => planPayments(10000, { cashReceived: null, transfers: [] })).toThrow('Falta cobrar $100.00')
    expect(() => planPayments(10000, { cashReceived: null, transfers: [10001] })).toThrow('más que el total')
    expect(() => planPayments(10000, { cashReceived: 100, transfers: [10000] })).toThrow('No hay importe')
    expect(() => planPayments(10000, { cashReceived: null, transfers: [0, 10000] })).toThrow('mayor que cero')
  })
  it('total cero no requiere pagos', () => {
    expect(planPayments(0, { cashReceived: null, transfers: [] }).cashAmount).toBe(0)
  })
})

describe('ticket HTML', () => {
  const ticket: TicketData = {
    widthMm: 80,
    business: { name: 'Abarrotes <Lupita>', address: 'Calle 1', phone: '555', taxId: '', footer: 'Gracias' },
    folio: 'V-000001',
    dateText: '09/12/2026, 12:00',
    cashier: 'Ana & Co',
    lines: [{ name: '<script>alert(1)</script>', qtyText: '0.35 kg', unitPriceText: '$180.00/kg', priceType: 'wholesale', discount: 100, total: 6200 }],
    subtotal: 6300,
    discountTotal: 100,
    total: 6200,
    payments: [{ label: 'Efectivo', amount: 6200, detail: null }],
    cashReceived: 10000,
    change: 3800,
    balanceDue: 0,
    isReprint: true,
    status: 'completed'
  }
  it('escapa todo dato capturado', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;')
    const html = renderTicketBody(ticket)
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('Abarrotes &lt;Lupita&gt;')
    expect(html).toContain('Ana &amp; Co')
  })
  it('muestra importes, cambio, reimpresión y leyenda no fiscal', () => {
    const html = renderTicketBody(ticket)
    expect(html).toContain('$63.00')
    expect(html).toContain('-$1.00')
    expect(html).toContain('$62.00')
    expect(html).toContain('$38.00')
    expect(html).toContain('REIMPRESIÓN')
    expect(html).toContain('no es un comprobante fiscal')
    expect(html).toContain('MAY')
  })
})

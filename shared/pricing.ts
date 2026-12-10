import { assertSafeInteger, formatMoney, lineAmount, MoneyError, percentOf, type Cents } from './money'

/**
 * Cálculo de importes de una venta (RF-008, RF-009, RF-004). Lo usan el Main Process, que es
 * la fuente de verdad, y la interfaz para mostrar el carrito; por eso es código puro sin E/S.
 *
 * Reglas:
 * - Importe bruto de línea = redondeo(cantidad base × precio por unidad comercial ÷ factor), una vez por línea.
 * - El descuento de línea se aplica sobre el bruto de esa línea.
 * - El descuento de venta se reparte entre las líneas en proporción a su neto, con residuo mayor,
 *   para que cada línea guarde su descuento real (lo necesitan las devoluciones parciales).
 * - subtotal = Σ brutos; discountTotal = Σ descuentos; total = subtotal − discountTotal = Σ netos.
 */

/** Descuento capturado: importe fijo en centavos o porcentaje en puntos base (100 = 1 %). */
export type DiscountSpec = { kind: 'amount'; value: Cents } | { kind: 'percent'; value: number }

export interface PricingLineInput {
  /** Cantidad en unidad base (piezas, gramos o mililitros). */
  qty: number
  /** Precio por unidad comercial, en centavos. */
  unitPrice: Cents
  factor: number
  discount?: DiscountSpec | null
}

export interface PricedLine {
  gross: Cents
  /** Descuento capturado en la línea. */
  lineDiscount: Cents
  /** Parte del descuento de venta que le toca a la línea. */
  saleDiscountShare: Cents
  /** lineDiscount + saleDiscountShare. */
  discountAmount: Cents
  lineTotal: Cents
}

export interface PricedCart {
  lines: PricedLine[]
  subtotal: Cents
  lineDiscountTotal: Cents
  saleDiscount: Cents
  discountTotal: Cents
  total: Cents
}

export class PricingError extends MoneyError {}

/** Importe de un descuento sobre una base. Rechaza descuentos mayores que la base. */
export function discountValue(base: Cents, spec: DiscountSpec | null | undefined): Cents {
  assertSafeInteger(base, 'base')
  if (!spec) return 0
  assertSafeInteger(spec.value, 'descuento')
  if (spec.value < 0) throw new PricingError('El descuento no puede ser negativo')
  let amount: Cents
  if (spec.kind === 'percent') {
    if (spec.value > 10000) throw new PricingError('El descuento no puede pasar de 100 %')
    amount = percentOf(base, spec.value)
  } else {
    amount = spec.value
  }
  if (amount > base) throw new PricingError('El descuento no puede ser mayor que el importe')
  return amount
}

/**
 * Reparte `amount` entre pesos enteros no negativos en proporción, con el método de residuo mayor.
 * La suma del resultado es exactamente `amount`. A igual residuo, gana el primer índice.
 */
export function distributeProportionally(amount: Cents, weights: Cents[]): Cents[] {
  assertSafeInteger(amount, 'importe')
  if (amount < 0) throw new PricingError('El importe a repartir no puede ser negativo')
  const total = weights.reduce((s, w) => s + w, 0)
  if (amount === 0) return weights.map(() => 0)
  if (amount > total) throw new PricingError('El descuento no puede ser mayor que el importe')
  const big = BigInt(amount)
  const bigTotal = BigInt(total)
  const shares = weights.map((w) => {
    const product = big * BigInt(w)
    return { floor: Number(product / bigTotal), remainder: product % bigTotal }
  })
  let leftover = amount - shares.reduce((s, x) => s + x.floor, 0)
  const order = shares
    .map((s, index) => ({ index, remainder: s.remainder }))
    .sort((a, b) => (a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1))
  const result = shares.map((s) => s.floor)
  for (const { index } of order) {
    if (leftover === 0) break
    // Nunca se asigna más que el peso de la línea: el neto no puede quedar negativo.
    if (result[index]! < weights[index]!) {
      result[index]! += 1
      leftover -= 1
    }
  }
  return result
}

/** Calcula todas las líneas y totales de un carrito. */
export function priceCart(lines: PricingLineInput[], saleDiscount?: DiscountSpec | null): PricedCart {
  const partial = lines.map((line) => {
    const gross = lineAmount(line.qty, line.unitPrice, line.factor)
    const lineDiscount = discountValue(gross, line.discount)
    return { gross, lineDiscount, net: gross - lineDiscount }
  })
  const netSum = partial.reduce((s, l) => s + l.net, 0)
  const saleDiscountAmount = discountValue(netSum, saleDiscount)
  const shares = distributeProportionally(
    saleDiscountAmount,
    partial.map((l) => l.net)
  )
  const priced: PricedLine[] = partial.map((l, i) => {
    const share = shares[i]!
    return {
      gross: l.gross,
      lineDiscount: l.lineDiscount,
      saleDiscountShare: share,
      discountAmount: l.lineDiscount + share,
      lineTotal: l.net - share
    }
  })
  const subtotal = priced.reduce((s, l) => s + l.gross, 0)
  const lineDiscountTotal = priced.reduce((s, l) => s + l.lineDiscount, 0)
  const discountTotal = lineDiscountTotal + saleDiscountAmount
  return {
    lines: priced,
    subtotal,
    lineDiscountTotal,
    saleDiscount: saleDiscountAmount,
    discountTotal,
    total: subtotal - discountTotal
  }
}

/** true si `discount` sobre `base` supera el límite en puntos base (comparación exacta, sin flotantes). */
export function exceedsDiscountLimit(discount: Cents, base: Cents, limitBp: number): boolean {
  if (discount <= 0) return false
  if (base <= 0) return true
  return BigInt(discount) * 10000n > BigInt(base) * BigInt(limitBp)
}

export type PaymentMethod = 'cash' | 'transfer'

export interface PaymentPlanInput {
  cashReceived: Cents | null
  transfers: Cents[]
}

export interface PaymentPlan {
  /** Importe en efectivo que se cobra (entra a caja). */
  cashAmount: Cents
  cashReceived: Cents | null
  change: Cents
  transferTotal: Cents
}

/**
 * RN-021: la suma de lo cobrado iguala el total.
 * Las transferencias se aplican primero por su importe exacto; el efectivo cubre el resto y da cambio.
 */
export function planPayments(total: Cents, input: PaymentPlanInput): PaymentPlan {
  assertSafeInteger(total, 'total')
  const transferTotal = input.transfers.reduce((s, t) => {
    assertSafeInteger(t, 'transferencia')
    if (t <= 0) throw new PricingError('Cada transferencia debe ser mayor que cero')
    return s + t
  }, 0)
  if (transferTotal > total) throw new PricingError('Las transferencias suman más que el total de la venta')
  const cashDue = total - transferTotal
  if (cashDue === 0) {
    if (input.cashReceived !== null && input.cashReceived > 0) {
      throw new PricingError('No hay importe pendiente para cobrar en efectivo')
    }
    return { cashAmount: 0, cashReceived: null, change: 0, transferTotal }
  }
  if (input.cashReceived === null) throw new PricingError(`Falta cobrar ${formatMoney(cashDue)}`)
  assertSafeInteger(input.cashReceived, 'recibido')
  if (input.cashReceived < cashDue) throw new PricingError('El efectivo recibido no cubre el importe')
  return { cashAmount: cashDue, cashReceived: input.cashReceived, change: input.cashReceived - cashDue, transferTotal }
}

/**
 * Dinero en centavos enteros. Nunca se usa punto flotante para importes.
 * $125.50 se guarda como 12550.
 */
export type Cents = number

export class MoneyError extends Error {}

export function assertSafeInteger(value: number, label = 'valor'): void {
  if (!Number.isSafeInteger(value)) throw new MoneyError(`${label} debe ser un entero seguro`)
}

/**
 * División entera con redondeo medio hacia arriba (half-up). Para negativos se redondea
 * de forma simétrica (alejándose de cero en el medio), así -2.5 → -3 y 2.5 → 3.
 */
export function divRoundHalfUp(numerator: number, denominator: number): number {
  assertSafeInteger(numerator, 'numerador')
  assertSafeInteger(denominator, 'denominador')
  if (denominator <= 0) throw new MoneyError('El denominador debe ser mayor que cero')
  const n = BigInt(numerator)
  const d = BigInt(denominator)
  const negative = n < 0n
  const abs = negative ? -n : n
  const q = (2n * abs + d) / (2n * d)
  const result = Number(negative ? -q : q)
  return result === 0 ? 0 : result
}

/**
 * a × b ÷ c con redondeo medio hacia arriba, calculado completo en BigInt: el producto intermedio puede
 * superar Number.MAX_SAFE_INTEGER sin perder precisión. Solo el resultado debe ser un entero seguro.
 */
export function mulDivRoundHalfUp(a: number, b: number, c: number): number {
  assertSafeInteger(a, 'factor a')
  assertSafeInteger(b, 'factor b')
  assertSafeInteger(c, 'divisor')
  if (c <= 0) throw new MoneyError('El divisor debe ser mayor que cero')
  const n = BigInt(a) * BigInt(b)
  const d = BigInt(c)
  const negative = n < 0n
  const abs = negative ? -n : n
  const q = (2n * abs + d) / (2n * d)
  const big = negative ? -q : q
  if (big > BigInt(Number.MAX_SAFE_INTEGER) || big < -BigInt(Number.MAX_SAFE_INTEGER)) throw new MoneyError('Importe fuera de rango')
  const result = Number(big)
  return result === 0 ? 0 : result
}
/**
 * Importe de una línea: cantidad en unidad base × precio por unidad comercial ÷ factor.
 * Ejemplo RF-008: 350 g × 18000 ¢/kg ÷ 1000 = 6300 ¢.
 * El redondeo se aplica una sola vez por línea.
 */
export function lineAmount(qtyBase: number, unitPriceCents: Cents, factor: number): Cents {
  assertSafeInteger(qtyBase, 'cantidad')
  assertSafeInteger(unitPriceCents, 'precio')
  if (qtyBase < 0 || unitPriceCents < 0) throw new MoneyError('Cantidad y precio no pueden ser negativos')
  const product = BigInt(qtyBase) * BigInt(unitPriceCents)
  if (product > BigInt(Number.MAX_SAFE_INTEGER)) throw new MoneyError('Importe fuera de rango')
  return divRoundHalfUp(Number(product), factor)
}

/** Porcentaje expresado en puntos base (1% = 100 pb), con redondeo medio hacia arriba. */
export function percentOf(amount: Cents, basisPoints: number): Cents {
  assertSafeInteger(amount, 'importe')
  assertSafeInteger(basisPoints, 'puntos base')
  return divRoundHalfUp(amount * basisPoints, 10000)
}

/** Cambio de un pago en efectivo. Lanza error si lo recibido no cubre el importe. */
export function cashChange(received: Cents, due: Cents): Cents {
  assertSafeInteger(received, 'recibido')
  assertSafeInteger(due, 'importe')
  if (received < due) throw new MoneyError('El efectivo recibido no cubre el importe')
  return received - due
}

const MONEY_RE = /^\s*\$?\s*(\d{1,3}(?:,\d{3})+|\d+)?(?:\.(\d{0,2}))?\s*$/

/**
 * Convierte texto capturado ("125.5", "$1,250.00", "80") a centavos sin pasar por float.
 * Devuelve null si el texto no es un importe válido no negativo con máximo 2 decimales.
 */
export function parseMoney(input: string): Cents | null {
  const match = MONEY_RE.exec(input)
  if (!match) return null
  const intPart = match[1]
  const decPart = match[2]
  if (intPart === undefined && (decPart === undefined || decPart === '')) return null
  const pesos = intPart ? Number(intPart.replaceAll(',', '')) : 0
  const cents = decPart ? Number(decPart.padEnd(2, '0')) : 0
  const total = pesos * 100 + cents
  return Number.isSafeInteger(total) ? total : null
}

/** Formato de moneda mexicana: 12550 → "$125.50", -500 → "-$5.00". */
export function formatMoney(cents: Cents): string {
  assertSafeInteger(cents, 'importe')
  const negative = cents < 0
  const abs = Math.abs(cents)
  const pesos = Math.trunc(abs / 100)
  const rest = String(abs % 100).padStart(2, '0')
  const withSep = String(pesos).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${negative ? '-' : ''}$${withSep}.${rest}`
}

/** Centavos a texto editable sin símbolo: 12550 → "125.50". */
export function centsToInput(cents: Cents): string {
  return formatMoney(cents).replace('$', '').replaceAll(',', '')
}

/**
 * Bloque 4B · suma exacta de importes en centavos con BigInt. Lanza MoneyError si algún sumando o el
 * resultado no es un entero seguro (nunca se pierde precisión en silencio).
 */
export function sumCents(values: Iterable<number>): Cents {
  let total = 0n
  for (const v of values) {
    assertSafeInteger(v, 'importe')
    total += BigInt(v)
  }
  return bigToCents(total)
}

/** Convierte un BigInt de centavos a number, solo si es un entero seguro. */
export function bigToCents(value: bigint): Cents {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < -BigInt(Number.MAX_SAFE_INTEGER)) throw new MoneyError('Importe fuera de rango')
  const n = Number(value)
  return n === 0 ? 0 : n
}

/**
 * Promedio en centavos (por ejemplo, ticket promedio = cobrado ÷ tickets) con redondeo half-up en BigInt.
 * Sin elementos devuelve 0.
 */
export function averageCents(total: Cents, count: number): Cents {
  assertSafeInteger(count, 'cantidad')
  if (count <= 0) return 0
  return divRoundHalfUp(total, count)
}

/**
 * Σ(qty × costo) ÷ factor, con la suma ya hecha en enteros (BigInt) y un solo redondeo half-up.
 * Para valorizar existencias: la suma por lote se acumula exacta y se redondea una vez por producto.
 */
export function bigDivRoundHalfUp(numerator: bigint, denominator: number): Cents {
  assertSafeInteger(denominator, 'divisor')
  if (denominator <= 0) throw new MoneyError('El divisor debe ser mayor que cero')
  const d = BigInt(denominator)
  const negative = numerator < 0n
  const abs = negative ? -numerator : numerator
  const q = (2n * abs + d) / (2n * d)
  return bigToCents(negative ? -q : q)
}

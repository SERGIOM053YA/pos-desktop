/**
 * Cantidades en unidad base entera: piezas, gramos o mililitros (RF-008).
 * Pieza → factor 1; kilogramo → 1000 g; litro → 1000 ml.
 */
export type BaseUnit = 'piece' | 'g' | 'ml'

export const BASE_UNIT_LABEL: Record<BaseUnit, string> = { piece: 'pza', g: 'g', ml: 'ml' }

/** Decimales permitidos al capturar en unidad comercial según el factor (1000 → 3). */
export function decimalsForFactor(factor: number): number {
  if (!Number.isInteger(factor) || factor <= 0) throw new Error('Factor inválido')
  let decimals = 0
  let f = factor
  while (f % 10 === 0) {
    f /= 10
    decimals++
  }
  if (f !== 1) throw new Error('El factor debe ser potencia de 10')
  return decimals
}

/**
 * Convierte una cantidad capturada en unidad comercial ("0.350" kg) a unidad base (350 g),
 * sin punto flotante. Devuelve null si el texto no es válido, si sobra precisión o si es ≤ 0.
 */
export function toBaseQty(input: string, factor: number): number | null {
  const decimals = decimalsForFactor(factor)
  const match = /^\s*(\d+)?(?:\.(\d*))?\s*$/.exec(input)
  if (!match) return null
  const intPart = match[1] ?? ''
  const decPart = match[2] ?? ''
  if (intPart === '' && decPart === '') return null
  if (decPart.replace(/0+$/, '').length > decimals) return null
  const base = Number(intPart || '0') * factor + Number(decPart.padEnd(decimals, '0').slice(0, decimals) || '0')
  if (!Number.isSafeInteger(base) || base <= 0) return null
  return base
}

/** Unidad base a texto en unidad comercial: 14650 g con factor 1000 → "14.65". */
export function fromBaseQty(qtyBase: number, factor: number): string {
  const decimals = decimalsForFactor(factor)
  if (decimals === 0) return String(qtyBase)
  const negative = qtyBase < 0
  const abs = Math.abs(qtyBase)
  const whole = Math.trunc(abs / factor)
  const frac = String(abs % factor).padStart(decimals, '0').replace(/0+$/, '')
  return `${negative ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`
}

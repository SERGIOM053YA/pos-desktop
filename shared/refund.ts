import { mulDivRoundHalfUp } from './money'

/**
 * Importe a devolver de `qty` unidades de una línea, proporcional a lo que se cobró por ella (RF-015).
 * La última devolución de la línea entrega exactamente el saldo, para que no se pierdan centavos.
 * Lo usan el servicio (cálculo oficial) y la interfaz (vista previa).
 */
export function refundAmount(lineTotal: number, lineQty: number, alreadyQty: number, alreadyAmount: number, qty: number): number {
  const remainingAmount = lineTotal - alreadyAmount
  if (alreadyQty + qty >= lineQty) return remainingAmount
  // BE-S3-001: entero exacto (BigInt) y half-up; lineTotal × qty puede exceder 2^53.
  return Math.min(remainingAmount, mulDivRoundHalfUp(lineTotal, qty, lineQty))
}

/**
 * Reparte el importe de una partida devuelta entre lo que regresó al lote y lo que fue merma (BE-S3-001):
 * reingreso = importe × reingresado ÷ total, half-up en BigInt; la merma se lleva el resto, así la suma
 * es exactamente el importe.
 */
export function splitRefundAmount(amount: number, restockedQty: number, totalQty: number): { restocked: number; wasted: number } {
  if (restockedQty >= totalQty) return { restocked: amount, wasted: 0 }
  if (restockedQty <= 0) return { restocked: 0, wasted: amount }
  const restocked = mulDivRoundHalfUp(amount, restockedQty, totalQty)
  return { restocked, wasted: amount - restocked }
}
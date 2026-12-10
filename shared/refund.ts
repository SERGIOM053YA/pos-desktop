/**
 * Importe a devolver de `qty` unidades de una línea, proporcional a lo que se cobró por ella (RF-015).
 * La última devolución de la línea entrega exactamente el saldo, para que no se pierdan centavos.
 * Lo usan el servicio (cálculo oficial) y la interfaz (vista previa).
 */
export function refundAmount(lineTotal: number, lineQty: number, alreadyQty: number, alreadyAmount: number, qty: number): number {
  const remainingAmount = lineTotal - alreadyAmount
  if (alreadyQty + qty >= lineQty) return remainingAmount
  return Math.min(remainingAmount, Math.round((lineTotal * qty) / lineQty))
}

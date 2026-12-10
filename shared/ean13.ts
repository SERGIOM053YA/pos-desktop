/**
 * EAN-13 y UPC-A. Los códigos internos usan prefijo 2 (rango de uso interno de tienda, RF-005).
 */
function checkDigitFor(digits: string): number {
  // Pesos 3 y 1 alternados empezando por la derecha del cuerpo (sin dígito verificador).
  let sum = 0
  for (let i = 0; i < digits.length; i++) {
    const d = digits.charCodeAt(digits.length - 1 - i) - 48
    sum += i % 2 === 0 ? d * 3 : d
  }
  return (10 - (sum % 10)) % 10
}

export function ean13CheckDigit(body12: string): number {
  if (!/^\d{12}$/.test(body12)) throw new Error('El cuerpo EAN-13 debe tener 12 dígitos')
  return checkDigitFor(body12)
}

export function isValidEan13(code: string): boolean {
  return /^\d{13}$/.test(code) && checkDigitFor(code.slice(0, 12)) === Number(code[12])
}

export function isValidUpcA(code: string): boolean {
  return /^\d{12}$/.test(code) && checkDigitFor(code.slice(0, 11)) === Number(code[11])
}

/** Code 128: ASCII imprimible, 1 a 48 caracteres. */
export function isValidCode128(code: string): boolean {
  return /^[\x20-\x7E]{1,48}$/.test(code)
}

export const INTERNAL_EAN_MAX_SEQUENCE = 99_999_999_999

/** Genera el EAN-13 interno número `sequence`: '2' + 11 dígitos + verificador. */
export function internalEan13(sequence: number): string {
  if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > INTERNAL_EAN_MAX_SEQUENCE) {
    throw new Error('Secuencia de código interno fuera de rango')
  }
  const body = `2${String(sequence).padStart(11, '0')}`
  return `${body}${ean13CheckDigit(body)}`
}

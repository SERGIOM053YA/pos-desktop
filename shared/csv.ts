/**
 * CSV para Excel en español (México): separador coma, fin de línea CRLF y BOM UTF-8 para que Excel
 * reconozca acentos. Los importes se exportan como número con punto decimal (125.50), sin símbolo.
 */
export type CsvCell = string | number | boolean | null | undefined

const BOM = '﻿'

/** Celdas que Excel interpretaría como fórmula (inyección CSV) se prefijan con apóstrofo. */
function neutralize(text: string): string {
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text
}

export function csvCell(value: CsvCell): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  if (typeof value === 'boolean') return value ? 'Sí' : 'No'
  const text = neutralize(value)
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

export function toCsv(headers: string[], rows: CsvCell[][]): string {
  const lines = [headers, ...rows].map((row) => row.map(csvCell).join(','))
  return BOM + lines.join('\r\n') + '\r\n'
}

/** Centavos → número con dos decimales para hojas de cálculo (12550 → 125.5). */
export function centsToNumber(cents: number): number {
  return Math.round(cents) / 100
}

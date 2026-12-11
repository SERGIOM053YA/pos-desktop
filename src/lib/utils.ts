import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'
import { formatMoney } from '@shared/money'
import { BASE_UNIT_LABEL, fromBaseQty, type BaseUnit } from '@shared/units'

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}

export const money = formatMoney

/** 14650 g → "14.65 kg"; 7 piezas → "7 pza". */
export function qty(qtyBase: number, factor: number, baseUnit: BaseUnit, unitCode?: string): string {
  if (factor === 1) return `${qtyBase} ${BASE_UNIT_LABEL[baseUnit]}`
  return `${fromBaseQty(qtyBase, factor)} ${unitCode ?? (baseUnit === 'g' ? 'kg' : 'l')}`
}

/** Zona usada antes de conocer la configuración (coincide con el valor por defecto de app.timezone). */
export const DEFAULT_TIME_ZONE = 'America/Mexico_City'

let displayTimeZone = DEFAULT_TIME_ZONE
let dateTime = buildFormatter(DEFAULT_TIME_ZONE)
let timeOnly = buildTimeFormatter(DEFAULT_TIME_ZONE)

function buildTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('es-MX', { timeZone, timeStyle: 'short' })
}

function buildFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('es-MX', { timeZone, dateStyle: 'short', timeStyle: 'short' })
}

/**
 * FE-006: fija la zona horaria del negocio (settings `app.timezone`, llega en SessionInfo).
 * Una zona inválida se ignora y se conserva la anterior. Devuelve la zona efectiva.
 */
export function setDisplayTimeZone(timeZone: string | null | undefined): string {
  if (!timeZone || timeZone === displayTimeZone) return displayTimeZone
  try {
    dateTime = buildFormatter(timeZone)
    timeOnly = buildTimeFormatter(timeZone)
    displayTimeZone = timeZone
  } catch {
    // RangeError: zona desconocida para Intl.
  }
  return displayTimeZone
}

export function getDisplayTimeZone(): string {
  return displayTimeZone
}

/** RNF-008: fechas guardadas en UTC, mostradas en la zona horaria configurada del negocio. */
export function formatDateTime(iso: string | null): string {
  return iso ? dateTime.format(new Date(iso)) : '—'
}

/** Solo la hora (p. ej. 09:30), en la zona del negocio. */
export function formatTime(iso: string | null): string {
  return iso ? timeOnly.format(new Date(iso)) : '—'
}

/** YYYY-MM-DD → DD/MM/AAAA, sin conversión de zona horaria (es fecha de calendario). */
export function formatDate(dateOnly: string | null): string {
  if (!dateOnly) return '—'
  const [y, m, d] = dateOnly.split('-')
  return `${d}/${m}/${y}`
}

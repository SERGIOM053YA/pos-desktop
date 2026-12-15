/**
 * Reloj inyectable: los servicios nunca llaman a `new Date()` directamente,
 * para que las pruebas controlen bloqueos, caducidades e inactividad.
 * Fechas en la base: ISO 8601 UTC. Caducidades: fecha de calendario local (RNF-008).
 */
export interface Clock {
  now(): Date
}

export const systemClock: Clock = { now: () => new Date() }

export class FixedClock implements Clock {
  private current: Date
  constructor(iso: string) {
    this.current = new Date(iso)
  }
  now(): Date {
    return new Date(this.current.getTime())
  }
  set(iso: string): void {
    this.current = new Date(iso)
  }
  advanceMinutes(minutes: number): void {
    this.current = new Date(this.current.getTime() + minutes * 60_000)
  }
  advanceDays(days: number): void {
    this.advanceMinutes(days * 24 * 60)
  }
}

export const toIso = (date: Date): string => date.toISOString()

/** Fecha de calendario YYYY-MM-DD en la zona horaria indicada. */
export function localDate(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date)
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')}`
}

/** Bloque 4B · fecha y hora «YYYY-MM-DD HH:mm» en la zona horaria indicada (para exportaciones). */
export function localDateTime(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  }).formatToParts(new Date(iso))
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`
}

/** Suma días a una fecha YYYY-MM-DD sin depender de la zona horaria local del equipo. */
export function addDays(dateOnly: string, days: number): string {
  const [y, m, d] = dateOnly.split('-').map(Number) as [number, number, number]
  const date = new Date(Date.UTC(y, m - 1, d + days))
  return date.toISOString().slice(0, 10)
}

/** Diferencia (ms) entre la hora local de `timeZone` y UTC en el instante `date`. */
function zoneOffsetMs(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }).formatToParts(date)
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0)
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'))
  return asUtc - Math.floor(date.getTime() / 1000) * 1000
}

/**
 * Instante UTC en que empieza el día `dateOnly` (00:00) en `timeZone` (RNF-008).
 * Ejemplo: 2026-12-10 en America/Mexico_City → 2026-12-10T06:00:00.000Z.
 * Se recalcula el desfase en el instante resultante para respetar cambios de horario.
 */
export function startOfLocalDayUtc(dateOnly: string, timeZone: string): string {
  const [y, m, d] = dateOnly.split('-').map(Number) as [number, number, number]
  const naive = Date.UTC(y, m - 1, d)
  let utc = naive - zoneOffsetMs(new Date(naive), timeZone)
  const second = zoneOffsetMs(new Date(utc), timeZone)
  utc = naive - second
  return new Date(utc).toISOString()
}

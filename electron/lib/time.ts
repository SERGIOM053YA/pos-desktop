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

/** Suma días a una fecha YYYY-MM-DD sin depender de la zona horaria local del equipo. */
export function addDays(dateOnly: string, days: number): string {
  const [y, m, d] = dateOnly.split('-').map(Number) as [number, number, number]
  const date = new Date(Date.UTC(y, m - 1, d + days))
  return date.toISOString().slice(0, 10)
}

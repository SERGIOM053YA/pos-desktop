import { cn, money } from '@/lib/utils'

/**
 * Bloque 4B · gráficos propios en HTML/CSS: sin dependencias, sin red y sin estilos ni scripts externos
 * (compatibles con la CSP). Viven en el chunk lazy de Reportes. Las barras se dimensionan en porcentaje,
 * así se adaptan a 1024×680 y 1366×800 sin medir el contenedor (sin ResizeObserver, limpio en jsdom).
 */

/** Moneda compacta para ejes: 1250000 ¢ → "$12.5 mil", 250000000 ¢ → "$2.5 M". Solo para etiquetas. */
export function compactMoney(cents: number): string {
  const sign = cents < 0 ? '-' : ''
  const pesos = Math.abs(cents) / 100
  const scales: Array<[number, string]> = [
    [1, ''],
    [1_000, ' mil'],
    [1_000_000, ' M']
  ]
  let i = pesos >= 1_000_000 ? 2 : pesos >= 1_000 ? 1 : 0
  // Si al redondear la cifra llega a 1000, sube de escala: $999.95 → "$1 mil", no "$1000".
  while (i < scales.length - 1 && round(pesos / scales[i]![0]) >= 1000) i++
  const [size, suffix] = scales[i]!
  return `${sign}$${round(pesos / size)}${suffix}`
}

const round = (n: number) => (n >= 100 ? Math.round(n) : Math.round(n * 10) / 10)

export interface BarDatum {
  key: string | number
  label: string
  value: number
  /** Texto del valor (moneda completa, cantidad con unidad). */
  display: string
}

/** Barras horizontales: etiqueta, barra proporcional y valor. Valores negativos se muestran en rojo. */
export function HBarChart({ data, label, empty = 'Sin datos para graficar.' }: { data: BarDatum[]; label: string; empty?: string }) {
  if (data.length === 0) return <p className="px-4 py-6 text-center text-sm text-muted-foreground">{empty}</p>
  const max = Math.max(...data.map((d) => Math.abs(d.value)), 1)
  return (
    <figure role="img" aria-label={label} className="space-y-1.5 px-4 py-3" data-chart="hbar">
      {data.map((d) => {
        const pct = Math.max(0, Math.min(100, (Math.abs(d.value) / max) * 100))
        return (
          <div key={d.key} className="grid grid-cols-[minmax(0,16rem)_minmax(0,1fr)_auto] items-center gap-2 text-sm" title={`${d.label}: ${d.display}`}>
            <span className="truncate text-foreground">{d.label}</span>
            <span className="h-4 rounded bg-muted" aria-hidden>
              <span className={cn('block h-4 rounded', d.value < 0 ? 'bg-destructive' : 'bg-primary')} style={{ width: `${pct}%` }} />
            </span>
            <span className={cn('min-w-20 text-right tabular-nums', d.value < 0 && 'text-destructive')}>{d.display}</span>
          </div>
        )
      })}
    </figure>
  )
}

export interface TrendPoint {
  day: string
  /** Centavos. */
  value: number
}

/** A partir de cuántos días la tendencia quita el hueco entre columnas. */
export const DENSE_DAYS = 60

const shortDay = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`

/**
 * Columnas por día con línea base en cero (las devoluciones pueden dejar un día en negativo). Eje Y con
 * tres marcas en moneda compacta; el tooltip (title) muestra la cifra completa.
 */
export function TrendChart({ points, label }: { points: TrendPoint[]; label: string }) {
  if (points.length === 0) return <p className="px-4 py-6 text-center text-sm text-muted-foreground">Sin movimientos en el periodo.</p>
  const maxPos = Math.max(0, ...points.map((p) => p.value))
  const maxNeg = Math.max(0, ...points.map((p) => -p.value))
  const span = maxPos + maxNeg || 1
  const posShare = (maxPos / span) * 100
  const ticks = maxNeg > 0 ? [maxPos, 0, -maxNeg] : [maxPos, Math.round(maxPos / 2), 0]
  const labelEvery = Math.max(1, Math.ceil(points.length / 8))
  // UX-4B-001: con más de 60 días el hueco de 1 px entre columnas se come el ancho útil (366 días en 1024×680).
  const dense = points.length > DENSE_DAYS
  return (
    <figure role="img" aria-label={label} className="px-4 py-3" data-chart="trend" data-dense={dense || undefined}>
      <div className="flex h-44 gap-2">
        <div className="flex w-16 shrink-0 flex-col justify-between text-right text-[11px] tabular-nums text-muted-foreground" aria-hidden>
          {ticks.map((t, i) => (
            <span key={i}>{compactMoney(t)}</span>
          ))}
        </div>
        <div className={cn('relative flex min-w-0 flex-1 items-stretch border-l border-border', !dense && 'gap-px')} data-trend="bars">
          <span className="pointer-events-none absolute inset-x-0 border-t border-dashed border-slate-300" style={{ top: `${posShare}%` }} aria-hidden />
          {points.map((p) => {
            const h = (Math.abs(p.value) / span) * 100
            return (
              <div key={p.day} className="relative min-w-0 flex-1" title={`${shortDay(p.day)}: ${money(p.value)}`}>
                <span
                  className={cn('absolute inset-x-[15%] rounded-sm', p.value < 0 ? 'bg-destructive' : 'bg-primary')}
                  style={p.value < 0 ? { top: `${posShare}%`, height: `${h}%` } : { bottom: `${100 - posShare}%`, height: `${h}%` }}
                />
              </div>
            )
          })}
        </div>
      </div>
      <div className={cn('ml-18 flex text-[11px] text-muted-foreground', !dense && 'gap-px')} data-trend="labels" aria-hidden>
        {points.map((p, i) => (
          <span key={p.day} className="min-w-0 flex-1 overflow-visible whitespace-nowrap">
            {i % labelEvery === 0 ? shortDay(p.day) : ''}
          </span>
        ))}
      </div>
    </figure>
  )
}

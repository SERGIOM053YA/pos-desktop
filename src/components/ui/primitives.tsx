import { cloneElement, isValidElement, useId } from 'react'
import type { ComponentProps, ComponentType, HTMLAttributes, LabelHTMLAttributes, ReactNode, TdHTMLAttributes, ThHTMLAttributes } from 'react'
import { AlertCircle, AlertTriangle, CheckCircle2, Info } from 'lucide-react'
import { cn } from '@/lib/utils'

const field =
  'flex h-9 w-full rounded-md border border-input bg-card px-3 py-1 text-sm text-foreground shadow-xs transition-colors placeholder:text-slate-500 focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:bg-muted disabled:opacity-60 aria-[invalid=true]:border-destructive aria-[invalid=true]:ring-destructive/30'

export function Input({ className, ...props }: ComponentProps<'input'>) {
  return <input className={cn(field, className)} {...props} />
}

export function Textarea({ className, ...props }: ComponentProps<'textarea'>) {
  return <textarea className={cn(field, 'h-auto min-h-16 py-2', className)} {...props} />
}

export function Select({ className, ...props }: ComponentProps<'select'>) {
  return <select className={cn(field, 'pr-8', className)} {...props} />
}

export function Label({ className, ...props }: LabelHTMLAttributes<HTMLLabelElement>) {
  return <label className={cn('text-sm font-medium leading-none text-foreground', className)} {...props} />
}

/** Tarjeta blanca elevada: borde sutil + sombra ligera, contrasta con el lienzo gris. */
export function Card({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('rounded-lg border bg-card shadow-card', className)} {...props} />
}

export function CardHeader({ title, description, actions }: { title: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 border-b px-5 py-3.5">
      <div className="min-w-0">
        <h3 className="text-[15px] font-semibold leading-6">{title}</h3>
        {description && <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>}
    </div>
  )
}

/** Tarjeta de filtros: controles alineados al fondo, se acomodan en varias filas en pantallas chicas. */
export function FilterBar({ className, children }: { className?: string; children: ReactNode }) {
  return <Card className={cn('flex flex-wrap items-end gap-3 px-4 py-3', className)}>{children}</Card>
}

const badgeTones = {
  default: 'bg-secondary text-secondary-foreground ring-slate-300/60',
  primary: 'bg-primary-soft text-primary-hover ring-primary/20',
  success: 'bg-success-soft text-success-strong ring-success/20',
  warning: 'bg-warning-soft text-warning-strong ring-warning/25',
  danger: 'bg-destructive-soft text-destructive-strong ring-destructive/20',
  info: 'bg-info-soft text-info-strong ring-info/20',
  muted: 'bg-muted text-muted-foreground ring-slate-300/60'
}

export type BadgeTone = keyof typeof badgeTones

export function Badge({ tone = 'default', className, ...props }: HTMLAttributes<HTMLSpanElement> & { tone?: BadgeTone }) {
  return (
    <span
      className={cn('inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset', badgeTones[tone], className)}
      {...props}
    />
  )
}

export function Table({ className, ...props }: HTMLAttributes<HTMLTableElement>) {
  return (
    <div className="w-full overflow-auto">
      <table className={cn('w-full caption-bottom text-sm tabular-nums', className)} {...props} />
    </div>
  )
}
export const THead = (p: HTMLAttributes<HTMLTableSectionElement>) => <thead className="bg-muted [&_tr]:border-b [&_tr]:hover:bg-transparent" {...p} />
export const TBody = (p: HTMLAttributes<HTMLTableSectionElement>) => <tbody className="[&_tr:last-child]:border-0" {...p} />
export function Tr({ className, ...props }: HTMLAttributes<HTMLTableRowElement>) {
  return <tr className={cn('border-b transition-colors hover:bg-slate-50', className)} {...props} />
}
export function Th({ className, ...props }: ThHTMLAttributes<HTMLTableCellElement>) {
  return (
    <th
      className={cn('h-9 whitespace-nowrap px-3 text-left align-middle text-xs font-semibold uppercase tracking-wide text-muted-foreground', className)}
      {...props}
    />
  )
}
export function Td({ className, ...props }: TdHTMLAttributes<HTMLTableCellElement>) {
  return <td className={cn('px-3 py-2.5 align-middle', className)} {...props} />
}

/** Fila de tabla vacía con icono opcional y texto útil. */
export function EmptyRow({ colSpan, children, icon: Icon }: { colSpan: number; children: ReactNode; icon?: ComponentType<{ className?: string }> }) {
  return (
    <tr>
      <td colSpan={colSpan} className="px-3 py-10 text-center text-sm text-muted-foreground">
        {Icon && <Icon className="mx-auto mb-2 size-8 text-slate-400" aria-hidden />}
        {children}
      </td>
    </tr>
  )
}

/** Estado vacío fuera de tablas (tarjetas, paneles). */
export function EmptyState({
  icon: Icon,
  title,
  children,
  className
}: {
  icon?: ComponentType<{ className?: string }>
  title: string
  children?: ReactNode
  className?: string
}) {
  return (
    <div className={cn('flex flex-col items-center justify-center px-6 py-10 text-center', className)}>
      {Icon && (
        <div className="mb-3 grid size-12 place-items-center rounded-full bg-muted">
          <Icon className="size-6 text-muted-foreground" aria-hidden />
        </div>
      )}
      <p className="font-medium">{title}</p>
      {children && <div className="mt-1 max-w-sm text-sm text-muted-foreground">{children}</div>}
    </div>
  )
}

/** Campo con etiqueta, ayuda y error. */
export function Field({ label, error, hint, children, className }: { label: string; error?: string; hint?: string; children: ReactNode; className?: string }) {
  const generated = useId()
  // Asocia la etiqueta con el control (accesibilidad y lectores de pantalla) cuando hay un solo hijo.
  const single = isValidElement<{ id?: string }>(children) ? children : null
  const id = single ? (single.props.id ?? generated) : undefined
  return (
    <div className={cn('grid gap-1.5', className)}>
      <Label htmlFor={id}>{label}</Label>
      {single && single.props.id === undefined ? cloneElement(single, { id }) : children}
      {error ? <p className="text-xs font-medium text-destructive">{error}</p> : hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  )
}

const alertTones = {
  danger: { box: 'border-destructive/30 bg-destructive-soft text-destructive-strong', icon: AlertCircle },
  warning: { box: 'border-warning/30 bg-warning-soft text-warning-strong', icon: AlertTriangle },
  info: { box: 'border-info/25 bg-info-soft text-info-strong', icon: Info },
  success: { box: 'border-success/25 bg-success-soft text-success-strong', icon: CheckCircle2 }
}

export function Alert({ tone = 'danger', children }: { tone?: 'danger' | 'warning' | 'info' | 'success'; children: ReactNode }) {
  const t = alertTones[tone]
  return (
    <div className={cn('flex items-start gap-2 rounded-md border px-3 py-2 text-sm', t.box)}>
      <t.icon className="mt-0.5 size-4 shrink-0" aria-hidden />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  )
}

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {description && <p className="mt-1 max-w-3xl text-sm text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  )
}

const kpiAccents = {
  neutral: { bar: 'bg-slate-300', value: 'text-foreground', icon: 'bg-muted text-muted-foreground' },
  primary: { bar: 'bg-primary', value: 'text-primary', icon: 'bg-primary-soft text-primary' },
  success: { bar: 'bg-success', value: 'text-success', icon: 'bg-success-soft text-success-strong' },
  warning: { bar: 'bg-warning', value: 'text-warning', icon: 'bg-warning-soft text-warning-strong' },
  danger: { bar: 'bg-destructive', value: 'text-destructive', icon: 'bg-destructive-soft text-destructive-strong' }
}

export type KpiAccent = keyof typeof kpiAccents

/** Indicador clave: etiqueta, cifra grande con cifras tabulares y acento semántico opcional. */
export function Kpi({
  label,
  value,
  hint,
  icon: Icon,
  accent = 'neutral',
  size = 'md',
  className
}: {
  label: string
  value: ReactNode
  hint?: ReactNode
  icon?: ComponentType<{ className?: string }>
  accent?: KpiAccent
  size?: 'sm' | 'md' | 'lg'
  className?: string
}) {
  const a = kpiAccents[accent]
  return (
    <Card className={cn('relative overflow-hidden px-4 py-3', className)}>
      {accent !== 'neutral' && <span className={cn('absolute inset-y-0 left-0 w-1', a.bar)} aria-hidden />}
      <div className="flex items-start justify-between gap-2">
        <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</div>
        {Icon && (
          <span className={cn('grid size-7 shrink-0 place-items-center rounded-md', a.icon)}>
            <Icon className="size-4" aria-hidden />
          </span>
        )}
      </div>
      <div
        className={cn(
          'mt-1 font-semibold tabular-nums leading-tight',
          size === 'lg' ? 'text-3xl' : size === 'md' ? 'text-2xl' : 'text-lg',
          accent === 'neutral' ? 'text-foreground' : a.value
        )}
      >
        {value}
      </div>
      {hint && <div className="mt-0.5 text-xs text-muted-foreground">{hint}</div>}
    </Card>
  )
}

/** Tecla de atajo estilizada. */
export function Kbd({ className, ...props }: HTMLAttributes<HTMLElement>) {
  return (
    <kbd
      className={cn(
        'inline-flex h-5 min-w-5 items-center justify-center rounded border border-slate-300 border-b-2 bg-card px-1 text-[11px] font-semibold text-slate-700',
        className
      )}
      {...props}
    />
  )
}

/** Indicador de carga accesible para pantallas y paneles. */
export function LoadingState({ label = 'Cargando…', className }: { label?: string; className?: string }) {
  return (
    <div role="status" aria-live="polite" className={cn('flex items-center justify-center gap-3 py-16 text-sm text-muted-foreground', className)}>
      <span className="size-4 rounded-full border-2 border-slate-300 border-t-primary motion-safe:animate-spin" aria-hidden />
      {label}
    </div>
  )
}

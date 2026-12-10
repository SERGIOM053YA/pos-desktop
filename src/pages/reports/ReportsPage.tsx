import { useEffect, useState } from 'react'
import { Download, RefreshCw } from 'lucide-react'
import { centsToNumber, toCsv, type CsvCell } from '@shared/csv'
import { fromBaseQty } from '@shared/units'
import type { SalesReportDto } from '@shared/types'
import type { PageProps } from '@/app/Shell'
import { useSession } from '@/app/session'
import { Button } from '@/components/ui/button'
import { Alert, Card, CardHeader, EmptyRow, Field, Input, PageHeader, Select, Table, TBody, Td, Th, THead, Tr } from '@/components/ui/primitives'
import { api, call, errorMessage } from '@/lib/api'
import { cn, formatDate, formatDateTime, getDisplayTimeZone, money, qty } from '@/lib/utils'

/** Fecha de calendario (YYYY-MM-DD) en la zona del negocio. */
export function localDate(date: Date, timeZone = getDisplayTimeZone()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
}

/** Primer día del mes de una fecha YYYY-MM-DD. */
export function monthStart(dateOnly: string): string {
  return `${dateOnly.slice(0, 7)}-01`
}

const METHOD = { cash: 'Efectivo', transfer: 'Transferencia' } as const

/** Filas del CSV: una sección por tabla, separadas por una línea en blanco. */
export function salesReportCsv(r: SalesReportDto): string {
  const rows: CsvCell[][] = []
  const blank = () => rows.push([])
  const m = centsToNumber
  rows.push(['Periodo', r.from, r.to], ['Cajero', r.userName ?? 'Todos'], ['Zona horaria', r.timezone])
  blank()
  rows.push(['Ventas', 'Total cobrado', 'Descuentos', 'Devoluciones', 'Venta neta', 'Costo', 'Utilidad', 'Canceladas', 'Importe cancelado', 'Merma por devolución'])
  const t = r.totals
  rows.push([t.salesCount, m(t.gross), m(t.discounts), m(t.refunds), m(t.net), m(t.cost), m(t.profit), t.cancelledCount, m(t.cancelledTotal), m(t.wasteCost)])
  blank()
  rows.push(['Día', 'Ventas', 'Total cobrado', 'Devoluciones', 'Venta neta', 'Costo', 'Utilidad'])
  for (const d of r.byDay) rows.push([d.day, d.salesCount, m(d.gross), m(d.refunds), m(d.net), m(d.cost), m(d.profit)])
  blank()
  rows.push(['Cajero', 'Ventas', 'Total cobrado', 'Devoluciones', 'Venta neta', 'Costo', 'Utilidad'])
  for (const c of r.byCashier) rows.push([c.userName, c.salesCount, m(c.gross), m(c.refunds), m(c.net), m(c.cost), m(c.profit)])
  blank()
  rows.push(['Producto', 'Cantidad', 'Unidad', 'Venta neta', 'Costo', 'Utilidad'])
  for (const p of r.topProducts) {
    rows.push([p.productName, Number(fromBaseQty(p.qty, p.factor)), p.factor === 1 ? 'pza' : p.baseUnit === 'g' ? 'kg' : 'l', m(p.net), m(p.cost), m(p.profit)])
  }
  blank()
  rows.push(['Forma de pago', 'Confirmado', 'Pendiente', 'Devuelto'])
  for (const p of r.byPayment) rows.push([METHOD[p.method], m(p.confirmed), m(p.pending), m(p.refunds)])
  const [header, ...body] = rows
  return toCsv(header!.map(String), body)
}

function Figure({ label, value, tone }: { label: string; value: string; tone?: 'good' | 'bad' }) {
  return (
    <div className="rounded-lg border bg-card p-4">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn('mt-1 text-xl font-semibold tabular-nums', tone === 'good' && 'text-emerald-600', tone === 'bad' && 'text-destructive')}>
        {value}
      </div>
    </div>
  )
}

/** RF-012: ventas y utilidad real por periodo y cajero, con exportación a CSV. */
export function ReportsPage(_props: PageProps) {
  const { can } = useSession()
  const global = can('reports.global')
  const today = localDate(new Date())
  const [from, setFrom] = useState(monthStart(today))
  const [to, setTo] = useState(today)
  const [userId, setUserId] = useState<number | null>(null)
  const [report, setReport] = useState<SalesReportDto | null>(null)
  const [cashiers, setCashiers] = useState<Map<number, string>>(new Map())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const canListUsers = global && can('users.view')

  // UX-S3-002: con users.view el selector de cajero se llena desde el inicio. Sin ese permiso (o si falla
  // la consulta) se llena con los cajeros que aparezcan en cada reporte.
  useEffect(() => {
    if (!canListUsers) return
    let alive = true
    call(api().users.list())
      .then((users) => {
        if (!alive) return
        setCashiers((prev) => {
          const next = new Map(prev)
          for (const u of users) if (!next.has(u.id)) next.set(u.id, u.fullName)
          return next
        })
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [canListUsers])

  const run = async () => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const r = await call(api().reports.sales({ from, to, userId: global ? userId : null }))
      setReport(r)
      if (global) {
        setCashiers((prev) => {
          const next = new Map(prev)
          for (const c of r.byCashier) next.set(c.userId, c.userName)
          return next
        })
      }
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const exportCsv = async () => {
    if (!report) return
    setError(null)
    setNotice(null)
    try {
      const path = await call(
        api().reports.saveCsv({ suggestedName: `ventas-${report.from}-a-${report.to}.csv`, content: salesReportCsv(report), report: 'sales' })
      )
      if (path) setNotice(`Reporte guardado en ${path}`)
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  const t = report?.totals

  return (
    <div className="max-w-6xl space-y-4">
      <PageHeader
        title="Reportes"
        description={global ? 'Ventas, devoluciones y utilidad real (costo de los lotes vendidos).' : 'Tus ventas, devoluciones y utilidad del periodo.'}
        actions={
          report && (
            <Button variant="outline" onClick={() => void exportCsv()}>
              <Download /> Exportar CSV
            </Button>
          )
        }
      />
      <Card>
        <form
          className="flex flex-wrap items-end gap-3 p-4"
          onSubmit={(e) => {
            e.preventDefault()
            void run()
          }}
        >
          <Field label="Desde" className="w-44">
            <Input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} required />
          </Field>
          <Field label="Hasta" className="w-44">
            <Input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} required />
          </Field>
          {global && (
            <Field label="Cajero" className="w-56">
              <Select value={userId ?? ''} onChange={(e) => setUserId(e.target.value ? Number(e.target.value) : null)}>
                <option value="">Todos</option>
                {[...cashiers].map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Button type="submit" disabled={busy || !from || !to}>
            <RefreshCw /> {busy ? 'Calculando…' : 'Consultar'}
          </Button>
        </form>
      </Card>
      {error && <Alert>{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      {!report && !error && <p className="text-sm text-muted-foreground">Elige el periodo y presiona Consultar.</p>}
      {report && t && (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Figure label={`Ventas (${t.salesCount})`} value={money(t.gross)} />
            <Figure label="Devoluciones" value={money(t.refunds)} />
            <Figure label="Venta neta" value={money(t.net)} />
            <Figure label="Utilidad" value={money(t.profit)} tone={t.profit < 0 ? 'bad' : 'good'} />
            <Figure label="Costo de lo vendido" value={money(t.cost)} />
            <Figure label="Descuentos" value={money(t.discounts)} />
            <Figure label={`Canceladas (${t.cancelledCount})`} value={money(t.cancelledTotal)} />
            <Figure label="Merma por devolución" value={money(t.wasteCost)} />
          </div>

          <Card>
            <CardHeader title="Por día" />
            <Table>
              <THead>
                <Tr>
                  <Th>Día</Th>
                  <Th className="text-right">Ventas</Th>
                  <Th className="text-right">Cobrado</Th>
                  <Th className="text-right">Devoluciones</Th>
                  <Th className="text-right">Neta</Th>
                  <Th className="text-right">Costo</Th>
                  <Th className="text-right">Utilidad</Th>
                </Tr>
              </THead>
              <TBody>
                {report.byDay.length === 0 && <EmptyRow colSpan={7}>Sin movimientos en el periodo.</EmptyRow>}
                {report.byDay.map((d) => (
                  <Tr key={d.day}>
                    <Td>{formatDate(d.day)}</Td>
                    <Td className="text-right tabular-nums">{d.salesCount}</Td>
                    <Td className="text-right tabular-nums">{money(d.gross)}</Td>
                    <Td className="text-right tabular-nums">{money(d.refunds)}</Td>
                    <Td className="text-right tabular-nums">{money(d.net)}</Td>
                    <Td className="text-right tabular-nums">{money(d.cost)}</Td>
                    <Td className="text-right font-medium tabular-nums">{money(d.profit)}</Td>
                  </Tr>
                ))}
              </TBody>
            </Table>
          </Card>

          <div className="grid gap-4 lg:grid-cols-2">
            {global && (
              <Card>
                <CardHeader title="Por cajero" description="Las devoluciones cuentan para quien hizo la venta original." />
                <Table>
                  <THead>
                    <Tr>
                      <Th>Cajero</Th>
                      <Th className="text-right">Ventas</Th>
                      <Th className="text-right">Neta</Th>
                      <Th className="text-right">Utilidad</Th>
                    </Tr>
                  </THead>
                  <TBody>
                    {report.byCashier.length === 0 && <EmptyRow colSpan={4}>Sin ventas.</EmptyRow>}
                    {report.byCashier.map((c) => (
                      <Tr key={c.userId}>
                        <Td>{c.userName}</Td>
                        <Td className="text-right tabular-nums">{c.salesCount}</Td>
                        <Td className="text-right tabular-nums">{money(c.net)}</Td>
                        <Td className="text-right tabular-nums">{money(c.profit)}</Td>
                      </Tr>
                    ))}
                  </TBody>
                </Table>
              </Card>
            )}
            <Card>
              <CardHeader title="Formas de pago" />
              <Table>
                <THead>
                  <Tr>
                    <Th>Método</Th>
                    <Th className="text-right">Confirmado</Th>
                    <Th className="text-right">Pendiente</Th>
                    <Th className="text-right">Devuelto</Th>
                  </Tr>
                </THead>
                <TBody>
                  {report.byPayment.map((p) => (
                    <Tr key={p.method}>
                      <Td>{METHOD[p.method]}</Td>
                      <Td className="text-right tabular-nums">{money(p.confirmed)}</Td>
                      <Td className="text-right tabular-nums">{money(p.pending)}</Td>
                      <Td className="text-right tabular-nums">{money(p.refunds)}</Td>
                    </Tr>
                  ))}
                </TBody>
              </Table>
            </Card>
          </div>

          <Card>
            <CardHeader title="Productos más vendidos" description="Cantidad neta de devoluciones, ordenados por venta neta." />
            <Table>
              <THead>
                <Tr>
                  <Th>Producto</Th>
                  <Th className="text-right">Cantidad</Th>
                  <Th className="text-right">Neta</Th>
                  <Th className="text-right">Costo</Th>
                  <Th className="text-right">Utilidad</Th>
                </Tr>
              </THead>
              <TBody>
                {report.topProducts.length === 0 && <EmptyRow colSpan={5}>Sin productos vendidos.</EmptyRow>}
                {report.topProducts.map((p) => (
                  <Tr key={p.productId}>
                    <Td>{p.productName}</Td>
                    <Td className="text-right tabular-nums">{qty(p.qty, p.factor, p.baseUnit)}</Td>
                    <Td className="text-right tabular-nums">{money(p.net)}</Td>
                    <Td className="text-right tabular-nums">{money(p.cost)}</Td>
                    <Td className="text-right tabular-nums">{money(p.profit)}</Td>
                  </Tr>
                ))}
              </TBody>
            </Table>
          </Card>

          {global && (
            <Card>
              <CardHeader title="Cortes de caja" description="Cajas abiertas dentro del periodo." />
              <Table>
                <THead>
                  <Tr>
                    <Th>Apertura</Th>
                    <Th>Cierre</Th>
                    <Th>Abrió</Th>
                    <Th className="text-right">Esperado</Th>
                    <Th className="text-right">Contado</Th>
                    <Th className="text-right">Diferencia</Th>
                  </Tr>
                </THead>
                <TBody>
                  {report.registers.length === 0 && <EmptyRow colSpan={6}>Sin cajas en el periodo.</EmptyRow>}
                  {report.registers.map((g) => (
                    <Tr key={g.id}>
                      <Td>{formatDateTime(g.openedAt)}</Td>
                      <Td>{g.closedAt ? formatDateTime(g.closedAt) : 'Abierta'}</Td>
                      <Td>{g.openedByName}</Td>
                      <Td className="text-right tabular-nums">{g.expectedCash === null ? '—' : money(g.expectedCash)}</Td>
                      <Td className="text-right tabular-nums">{g.countedCash === null ? '—' : money(g.countedCash)}</Td>
                      <Td className={cn('text-right tabular-nums', (g.difference ?? 0) < 0 && 'text-destructive')}>
                        {g.difference === null ? '—' : money(g.difference)}
                      </Td>
                    </Tr>
                  ))}
                </TBody>
              </Table>
            </Card>
          )}
        </>
      )}
    </div>
  )
}

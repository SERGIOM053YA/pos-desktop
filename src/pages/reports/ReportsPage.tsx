import { Fragment, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { BarChart3, ChevronDown, ChevronRight, Download, FileSpreadsheet, RefreshCw } from 'lucide-react'
import { centsToNumber, toCsv, type CsvCell } from '@shared/csv'
import { canSeeInventoryReport, type PermissionKey } from '@shared/permissions'
import type { ReportExportInput, ReportView } from '@shared/schemas'
import { fromBaseQty } from '@shared/units'
import type { InventoryReportDto, ReportRegisterRow, SaleDetailStatus, SalesDetailDto, SalesReportDto } from '@shared/types'
import type { PageProps } from '@/app/Shell'
import { useSession } from '@/app/session'
import { Button } from '@/components/ui/button'
import { Alert, Card, CardHeader, EmptyRow, EmptyState, Field, Input, Kpi, PageHeader, Select, Table, TBody, Td, Th, THead, Tr, type KpiAccent } from '@/components/ui/primitives'
import { api, call, errorMessage } from '@/lib/api'
import { cn, formatDate, formatDateTime, getDisplayTimeZone, money, qty } from '@/lib/utils'
import { HBarChart, TrendChart, type BarDatum } from './charts'
import { InventoryTab } from './InventoryTab'
import { SalesDetailTab, STATUS_LABEL } from './SalesDetailTab'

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

function Figure({ label, value, accent = 'neutral', size = 'sm' }: { label: string; value: string; accent?: KpiAccent; size?: 'sm' | 'md' }) {
  return <Kpi label={label} value={value} accent={accent} size={size} />
}

type TabId = ReportView

const tabId = (id: TabId) => `reportes-tab-${id}`
const panelId = (id: TabId) => `reportes-panel-${id}`

interface TabDef {
  id: TabId
  label: string
}

/** Pestañas visibles según permisos: Cortes solo con reports.global, Inventario con su permiso. */
export function reportTabs(can: (p: PermissionKey) => boolean): TabDef[] {
  const global = can('reports.global')
  const tabs: Array<TabDef | false> = [
    { id: 'summary', label: 'Resumen general' },
    { id: 'salesDetail', label: 'Ventas con detalle' },
    global && { id: 'registers', label: 'Cortes de caja' },
    canSeeInventoryReport(can) && { id: 'inventory', label: 'Inventario' },
    { id: 'cashiers', label: 'Vendedores' },
    { id: 'topProducts', label: 'Más vendidos' }
  ]
  return tabs.filter((t): t is TabDef => t !== false)
}

/** «Más vendidos» pide la tabla completa (máximo que acepta el Main). */
export const TOP_PRODUCTS_LIMIT = 500

/** Días YYYY-MM-DD de un rango inclusivo, con 0 en los días sin movimiento (el eje de la tendencia no se salta días). */
export function fillDays(from: string, to: string, values: Array<{ day: string; net: number }>): Array<{ day: string; value: number }> {
  const byDay = new Map(values.map((v) => [v.day, v.net]))
  const out: Array<{ day: string; value: number }> = []
  const end = Date.parse(`${to}T00:00:00Z`)
  for (let t = Date.parse(`${from}T00:00:00Z`), guard = 0; t <= end && guard < 400; t += 86_400_000, guard++) {
    const day = new Date(t).toISOString().slice(0, 10)
    out.push({ day, value: byDay.get(day) ?? 0 })
  }
  return out
}

/** Cantidad en unidad comercial (kg, l, piezas), solo para ordenar y graficar unidades. */
const commercialQty = (base: number, factor: number) => base / factor

export type TopMetric = 'amount' | 'units'

/** Top 10 de «Más vendidos» por importe neto o por unidades vendidas. */
export function topProductBars(products: SalesReportDto['topProducts'], metric: TopMetric): BarDatum[] {
  const sorted = [...products].sort((a, b) =>
    metric === 'amount'
      ? b.net - a.net || a.productName.localeCompare(b.productName)
      : commercialQty(b.qty, b.factor) - commercialQty(a.qty, a.factor) || a.productName.localeCompare(b.productName)
  )
  return sorted.slice(0, 10).map((p) => ({
    key: p.productId,
    label: p.productName,
    value: metric === 'amount' ? p.net : commercialQty(p.qty, p.factor),
    display: metric === 'amount' ? money(p.net) : qty(p.qty, p.factor, p.baseUnit)
  }))
}

/** RF-012 + Bloque 4B: reportes de ventas, detalle, cortes, inventario, vendedores y más vendidos. */
export function ReportsPage(_props: PageProps) {
  const { can } = useSession()
  const global = can('reports.global')
  const tabs = reportTabs(can)
  const today = localDate(new Date())
  const [selectedTab, setTab] = useState<TabId>('summary')
  // Si la pestaña elegida deja de estar permitida, se cae a la primera (siempre hay una pestaña activa y enfocable).
  const tab = tabs.some((d) => d.id === selectedTab) ? selectedTab : tabs[0]!.id
  const [from, setFrom] = useState(monthStart(today))
  const [to, setTo] = useState(today)
  const [userId, setUserId] = useState<number | null>(null)
  const [status, setStatus] = useState<SaleDetailStatus | null>(null)
  const [report, setReport] = useState<SalesReportDto | null>(null)
  const [detail, setDetail] = useState<SalesDetailDto | null>(null)
  const [inventory, setInventory] = useState<InventoryReportDto | null>(null)
  const [cashiers, setCashiers] = useState<Map<number, string>>(new Map())
  const [busy, setBusy] = useState(false)
  const [exporting, setExporting] = useState(false)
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

  const learnCashiers = (names: Array<{ userId: number; userName: string }>) => {
    if (!global) return
    setCashiers((prev) => {
      const next = new Map(prev)
      for (const c of names) next.set(c.userId, c.userName)
      return next
    })
  }

  const run = async () => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      if (tab === 'salesDetail') {
        const r = await call(api().reports.salesDetail({ from, to, userId: global ? userId : null, status }))
        setDetail(r)
        learnCashiers(r.tickets)
      } else {
        const r = await call(api().reports.sales({ from, to, userId: global ? userId : null, topProducts: TOP_PRODUCTS_LIMIT }))
        setReport(r)
        learnCashiers(r.byCashier)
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

  /** Filtros del reporte mostrado (no los del formulario): el Excel coincide con lo que se ve. */
  const exportRequest = (): ReportExportInput | null => {
    if (tab === 'inventory') {
      return inventory ? { view: 'inventory', filters: { categoryId: inventory.categoryId, stockStatus: inventory.stockStatus, expiryDays: inventory.expiryDays } } : null
    }
    if (tab === 'salesDetail') {
      return detail ? { view: 'salesDetail', filters: { from: detail.from, to: detail.to, userId: global ? detail.userId : null, status: detail.status } } : null
    }
    return report ? { view: tab, filters: { from: report.from, to: report.to, userId: global ? report.userId : null, topProducts: TOP_PRODUCTS_LIMIT } } : null
  }

  const exportExcel = async () => {
    const request = exportRequest()
    if (!request) return
    setError(null)
    setNotice(null)
    setExporting(true)
    try {
      const path = await call(api().reports.exportExcel(request))
      if (path) setNotice(`Reporte guardado en ${path}`)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setExporting(false)
    }
  }

  // UX-4B-001: pestañas accesibles por teclado (patrón WAI-ARIA): flechas, Inicio y Fin mueven foco y selección.
  const tabRefs = useRef(new Map<TabId, HTMLButtonElement>())
  const selectTab = (id: TabId) => {
    setTab(id)
    setNotice(null)
  }
  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    const i = tabs.findIndex((d) => d.id === tab)
    const next =
      e.key === 'ArrowRight' ? (i + 1) % tabs.length
      : e.key === 'ArrowLeft' ? (i - 1 + tabs.length) % tabs.length
      : e.key === 'Home' ? 0
      : e.key === 'End' ? tabs.length - 1
      : null
    if (next === null) return
    e.preventDefault()
    const id = tabs[next]!.id
    selectTab(id)
    tabRefs.current.get(id)?.focus()
  }

  const t = report?.totals
  const salesTab = tab !== 'inventory'
  const hasData = tab === 'inventory' ? inventory !== null : tab === 'salesDetail' ? detail !== null : report !== null

  return (
    <div className="max-w-6xl space-y-4">
      <PageHeader
        title="Reportes"
        description={global ? 'Ventas, devoluciones, utilidad real, inventario valorizado y cortes de caja.' : 'Tus ventas, devoluciones y utilidad del periodo.'}
        actions={
          <>
            {tab === 'summary' && report && (
              <Button variant="outline" onClick={() => void exportCsv()}>
                <Download /> Exportar CSV
              </Button>
            )}
            {hasData && (
              <Button variant="outline" onClick={() => void exportExcel()} disabled={exporting}>
                <FileSpreadsheet /> {exporting ? 'Exportando…' : 'Exportar Excel'}
              </Button>
            )}
          </>
        }
      />
      <div role="tablist" aria-label="Reportes" className="flex flex-wrap gap-1 rounded-lg border bg-card p-1" onKeyDown={onTabKey}>
        {tabs.map((d) => (
          <button
            key={d.id}
            ref={(el) => {
              if (el) tabRefs.current.set(d.id, el)
              else tabRefs.current.delete(d.id)
            }}
            type="button"
            role="tab"
            id={tabId(d.id)}
            aria-controls={tab === d.id ? panelId(d.id) : undefined}
            aria-selected={tab === d.id}
            tabIndex={tab === d.id ? 0 : -1}
            onClick={() => selectTab(d.id)}
            className={cn(
              'h-8 rounded-md px-3 text-sm font-medium transition-colors',
              tab === d.id ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground'
            )}
          >
            {d.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={panelId(tab)} aria-labelledby={tabId(tab)} tabIndex={0} className="space-y-4 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      {salesTab && (
        <Card>
          <form
            className="flex flex-wrap items-end gap-3 p-4"
            onSubmit={(e) => {
              e.preventDefault()
              void run()
            }}
          >
            <Field label="Desde" className="w-40">
              <Input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} required />
            </Field>
            <Field label="Hasta" className="w-40">
              <Input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} required />
            </Field>
            {global && (
              <Field label="Cajero" className="w-52">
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
            {tab === 'salesDetail' && (
              <Field label="Estado" className="w-48">
                <Select value={status ?? ''} onChange={(e) => setStatus(e.target.value ? (e.target.value as SaleDetailStatus) : null)}>
                  <option value="">Todos</option>
                  {(Object.keys(STATUS_LABEL) as SaleDetailStatus[]).map((k) => (
                    <option key={k} value={k}>
                      {STATUS_LABEL[k]}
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
      )}
      {error && <Alert>{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}

      {tab === 'inventory' && <InventoryTab report={inventory} onLoaded={setInventory} onError={setError} />}
      {tab === 'salesDetail' && (detail ? <SalesDetailTab report={detail} /> : !error && <Waiting />)}
      {salesTab && tab !== 'salesDetail' && !report && !error && <Waiting />}

      {tab === 'summary' && report && t && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Figure label={`Ventas (${t.salesCount})`} value={money(t.gross)} accent="primary" size="md" />
            <Figure label="Devoluciones" value={money(t.refunds)} accent={t.refunds > 0 ? 'warning' : 'neutral'} size="md" />
            <Figure label="Venta neta" value={money(t.net)} accent="primary" size="md" />
            <Figure label="Utilidad" value={money(t.profit)} accent={t.profit < 0 ? 'danger' : 'success'} size="md" />
            <Figure label="Costo de lo vendido" value={money(t.cost)} />
            <Figure label="Descuentos" value={money(t.discounts)} />
            <Figure label={`Canceladas (${t.cancelledCount})`} value={money(t.cancelledTotal)} />
            <Figure label="Merma por devolución" value={money(t.wasteCost)} />
          </div>

          <Card>
            <CardHeader title="Tendencia de ventas netas" description="Venta neta por día (cobrado menos devoluciones)." />
            <TrendChart label="Tendencia de ventas netas por día" points={fillDays(report.from, report.to, report.byDay)} />
          </Card>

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
            <CardHeader title="Productos más vendidos" description="Los 10 primeros por venta neta (neta de devoluciones). La lista completa está en «Más vendidos»." />
            <ProductTable products={report.topProducts.slice(0, 10)} />
          </Card>
        </>
      )}

      {tab === 'cashiers' && report && <CashiersTab report={report} global={global} />}
      {tab === 'topProducts' && report && <TopProductsTab report={report} />}
      {tab === 'registers' && report && <RegistersTab registers={report.registers} />}
      </div>
    </div>
  )
}

function Waiting() {
  return (
    <Card>
      <EmptyState icon={BarChart3} title="Elige el periodo y presiona Consultar." />
    </Card>
  )
}

function ProductTable({ products }: { products: SalesReportDto['topProducts'] }) {
  return (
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
        {products.length === 0 && <EmptyRow colSpan={5}>Sin productos vendidos.</EmptyRow>}
        {products.map((p) => (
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
  )
}

/** Vendedores: ventas brutas, devoluciones, netas, tickets y ticket promedio; comparativa con reports.global. */
function CashiersTab({ report, global }: { report: SalesReportDto; global: boolean }) {
  return (
    <>
      {global && (
        <Card>
          <CardHeader title="Comparativa por vendedor" description="Venta neta de cada vendedor en el periodo." />
          <HBarChart
            label="Venta neta por vendedor"
            empty="Sin ventas en el periodo."
            data={report.byCashier.map((c) => ({ key: c.userId, label: c.userName, value: c.net, display: money(c.net) }))}
          />
        </Card>
      )}
      <Card>
        <CardHeader title="Ventas por vendedor" description="Ticket promedio = total cobrado ÷ tickets. Las devoluciones cuentan para quien hizo la venta original." />
        <Table>
          <THead>
            <Tr>
              <Th>Vendedor</Th>
              <Th className="text-right">Tickets</Th>
              <Th className="text-right">Ventas brutas</Th>
              <Th className="text-right">Devoluciones</Th>
              <Th className="text-right">Ventas netas</Th>
              <Th className="text-right">Ticket promedio</Th>
              <Th className="text-right">Utilidad</Th>
            </Tr>
          </THead>
          <TBody>
            {report.byCashier.length === 0 && <EmptyRow colSpan={7}>Sin ventas en el periodo.</EmptyRow>}
            {report.byCashier.map((c) => (
              <Tr key={c.userId}>
                <Td>{c.userName}</Td>
                <Td className="text-right tabular-nums">{c.salesCount}</Td>
                <Td className="text-right tabular-nums">{money(c.gross)}</Td>
                <Td className="text-right tabular-nums">{money(c.refunds)}</Td>
                <Td className="text-right tabular-nums">{money(c.net)}</Td>
                <Td className="text-right font-medium tabular-nums">{money(c.averageTicket)}</Td>
                <Td className="text-right tabular-nums">{money(c.profit)}</Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      </Card>
    </>
  )
}

/** Más vendidos: gráfico del top 10 (importe o unidades) y la tabla completa. */
function TopProductsTab({ report }: { report: SalesReportDto }) {
  const [metric, setMetric] = useState<TopMetric>('amount')
  return (
    <>
      <Card>
        <CardHeader
          title="Top 10 productos"
          description={metric === 'amount' ? 'Por venta neta.' : 'Por unidades vendidas (piezas, kg o litros).'}
          actions={
            <div role="group" aria-label="Métrica del gráfico" className="flex gap-1">
              <Button size="sm" variant={metric === 'amount' ? 'default' : 'outline'} aria-pressed={metric === 'amount'} onClick={() => setMetric('amount')}>
                Importe
              </Button>
              <Button size="sm" variant={metric === 'units' ? 'default' : 'outline'} aria-pressed={metric === 'units'} onClick={() => setMetric('units')}>
                Unidades
              </Button>
            </div>
          }
        />
        <HBarChart label={metric === 'amount' ? 'Top 10 por importe' : 'Top 10 por unidades'} data={topProductBars(report.topProducts, metric)} empty="Sin productos vendidos." />
      </Card>
      <Card>
        <CardHeader
          title={
            report.topProductsTotal > report.topProducts.length
              ? `Primeros ${report.topProducts.length} de ${report.topProductsTotal} productos`
              : `Todos los productos (${report.topProducts.length})`
          }
          description="Cantidad neta de devoluciones, ordenados por venta neta."
        />
        <ProductTable products={report.topProducts} />
      </Card>
    </>
  )
}

/** Cortes de caja con detalle expandible por sesión. */
function RegistersTab({ registers }: { registers: ReportRegisterRow[] }) {
  const [open, setOpen] = useState<Set<number>>(new Set())
  const toggle = (id: number) =>
    setOpen((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  return (
    <Card>
      <CardHeader title="Sesiones de caja" description="Cajas abiertas dentro del periodo. En una caja abierta, el esperado es al momento de la consulta." />
      <Table>
        <THead>
          <Tr>
            <Th className="w-8" />
            <Th>Apertura</Th>
            <Th>Cierre</Th>
            <Th>Abrió</Th>
            <Th className="text-right">Esperado</Th>
            <Th className="text-right">Declarado</Th>
            <Th className="text-right">Diferencia</Th>
          </Tr>
        </THead>
        <TBody>
          {registers.length === 0 && <EmptyRow colSpan={7}>Sin cajas en el periodo.</EmptyRow>}
          {registers.map((g) => {
            const expanded = open.has(g.id)
            return (
              <Fragment key={g.id}>
                <Tr>
                  <Td className="px-1">
                    <Button size="icon" variant="ghost" aria-expanded={expanded} aria-label={`Ver detalle de la caja ${g.id}`} onClick={() => toggle(g.id)}>
                      {expanded ? <ChevronDown /> : <ChevronRight />}
                    </Button>
                  </Td>
                  <Td>{formatDateTime(g.openedAt)}</Td>
                  <Td>{g.closedAt ? formatDateTime(g.closedAt) : 'Abierta'}</Td>
                  <Td>{g.openedByName}</Td>
                  <Td className="text-right tabular-nums">{money(g.expectedCash ?? g.expectedCashNow)}</Td>
                  <Td className="text-right tabular-nums">{g.countedCash === null ? '—' : money(g.countedCash)}</Td>
                  <Td className={cn('text-right tabular-nums', (g.difference ?? 0) < 0 && 'text-destructive')}>
                    {g.difference === null ? '—' : money(g.difference)}
                  </Td>
                </Tr>
                {expanded && (
                  <tr className="border-b bg-muted/40">
                    <td colSpan={7} className="px-4 py-3">
                      <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm md:grid-cols-4" aria-label={`Detalle de la caja ${g.id}`}>
                        <Pair label="Fondo inicial" value={money(g.openingAmount)} />
                        <Pair label="Ventas en efectivo" value={money(g.cashSales)} />
                        <Pair label="Transferencias" value={money(g.transferSales)} />
                        <Pair label="Tickets" value={String(g.salesCount)} />
                        <Pair label="Entradas" value={money(g.movementsIn)} />
                        <Pair label="Salidas" value={money(g.movementsOut)} />
                        <Pair label="Devoluciones en efectivo" value={money(g.cashRefunds)} />
                        <Pair label="Efectivo esperado" value={money(g.expectedCash ?? g.expectedCashNow)} />
                        <Pair label="Cerró" value={g.closedByName ?? '—'} />
                      </dl>
                    </td>
                  </tr>
                )}
              </Fragment>
            )
          })}
        </TBody>
      </Table>
    </Card>
  )
}

function Pair({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="tabular-nums">{value}</dd>
    </div>
  )
}

import { useEffect, useState } from 'react'
import { Boxes, RefreshCw } from 'lucide-react'
import type { CategoryDto, InventoryReportDto, InventoryStockStatus } from '@shared/types'
import { Button } from '@/components/ui/button'
import { Badge, Card, CardHeader, EmptyRow, EmptyState, Field, Input, Kpi, Select, Table, TBody, Td, Th, THead, Tr, type BadgeTone } from '@/components/ui/primitives'
import { api, call, errorMessage } from '@/lib/api'
import { cn, money, qty } from '@/lib/utils'

const STOCK_LABEL: Record<InventoryStockStatus, string> = { ok: 'OK', low: 'Bajo', out: 'Agotado' }
const STOCK_TONE: Record<InventoryStockStatus, BadgeTone> = { ok: 'success', low: 'warning', out: 'danger' }

/**
 * Bloque 4B · inventario valorizado. El stock vendible no incluye lotes caducados; lo caducado (pendiente
 * de merma) y lo próximo a caducar se muestran en columnas aparte.
 */
export function InventoryTab({
  report,
  onLoaded,
  onError
}: {
  report: InventoryReportDto | null
  onLoaded: (r: InventoryReportDto) => void
  onError: (message: string | null) => void
}) {
  const [categories, setCategories] = useState<CategoryDto[]>([])
  const [categoryId, setCategoryId] = useState<number | null>(report?.categoryId ?? null)
  const [stockStatus, setStockStatus] = useState<'all' | 'low' | 'out'>(report?.stockStatus ?? 'all')
  const [expiryDays, setExpiryDays] = useState(String(report?.expiryDays ?? 30))
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    call(api().catalog.categories({ includeInactive: false }))
      .then((list) => alive && setCategories(list))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  const days = Number(expiryDays)
  const validDays = Number.isInteger(days) && days >= 1 && days <= 365

  const run = async () => {
    setBusy(true)
    onError(null)
    try {
      onLoaded(await call(api().reports.inventory({ categoryId, stockStatus, expiryDays: days })))
    } catch (e) {
      onError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const k = report?.kpis
  return (
    <>
      <Card>
        <form
          className="flex flex-wrap items-end gap-3 p-4"
          onSubmit={(e) => {
            e.preventDefault()
            void run()
          }}
        >
          <Field label="Categoría" className="w-52">
            <Select value={categoryId ?? ''} onChange={(e) => setCategoryId(e.target.value ? Number(e.target.value) : null)}>
              <option value="">Todas</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Estado de stock" className="w-44">
            <Select value={stockStatus} onChange={(e) => setStockStatus(e.target.value as 'all' | 'low' | 'out')}>
              <option value="all">Todos</option>
              <option value="low">Bajo o agotado</option>
              <option value="out">Agotado</option>
            </Select>
          </Field>
          <Field label="Caduca en (días)" className="w-36" error={validDays ? undefined : 'Entre 1 y 365'}>
            <Input type="number" min={1} max={365} value={expiryDays} onChange={(e) => setExpiryDays(e.target.value)} />
          </Field>
          <Button type="submit" disabled={busy || !validDays}>
            <RefreshCw /> {busy ? 'Calculando…' : 'Consultar inventario'}
          </Button>
        </form>
      </Card>

      {!report && (
        <Card>
          <EmptyState icon={Boxes} title="Elige los filtros y presiona Consultar inventario." />
        </Card>
      )}

      {report && k && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <Kpi label="SKUs activos" value={String(k.activeSkus)} size="sm" />
            <Kpi label="Valor a costo (vendible)" value={money(k.costValue)} accent="primary" size="sm" />
            <Kpi label="Valor a precio venta" value={money(k.saleValue)} accent="success" size="sm" hint={`Margen ${money(k.margin)}`} />
            <Kpi label="Stock bajo" value={String(k.lowStockCount)} accent={k.lowStockCount > 0 ? 'warning' : 'neutral'} size="sm" hint={`${k.outOfStockCount} agotados`} />
            <Kpi
              label="Lotes caducados / por caducar"
              value={`${k.expiredBatches} / ${k.expiringBatches}`}
              accent={k.expiredBatches > 0 ? 'danger' : 'neutral'}
              size="sm"
              hint={`Costo caducado ${money(k.expiredCostValue)}`}
            />
          </div>
          <Card>
            <CardHeader
              title="Existencias valorizadas"
              description={`Al ${report.today}. Valor a costo con el costo real de cada lote vigente. «Por caducar» ya está incluido en el stock vendible; lo caducado no cuenta y solo puede salir como merma.`}
            />
            <Table>
              <THead>
                <Tr>
                  <Th>Producto</Th>
                  <Th className="text-right">Stock vendible</Th>
                  <Th>Estado</Th>
                  <Th className="text-right">Valor costo</Th>
                  <Th className="text-right">Valor venta</Th>
                  <Th className="hidden text-right xl:table-cell">Margen</Th>
                  <Th className="text-right" title="Incluido en el stock vendible: todavía se puede vender">
                    Por caducar ({report.expiryDays} d)
                  </Th>
                  <Th className="text-right" title="No cuenta en el stock vendible: solo puede salir como merma">
                    Caducado
                  </Th>
                </Tr>
              </THead>
              <TBody>
                {report.rows.length === 0 && <EmptyRow colSpan={8}>Sin productos con esos filtros.</EmptyRow>}
                {report.rows.map((p) => (
                  <Tr key={p.productId}>
                    <Td className="min-w-32">
                      <div className="font-medium">{p.productName}</div>
                      <div className="text-xs text-muted-foreground">
                        {p.internalCode}
                        {p.categoryName ? ` · ${p.categoryName}` : ''}
                      </div>
                    </Td>
                    <Td className="whitespace-nowrap text-right tabular-nums">
                      <div>{qty(p.stock, p.factor, p.baseUnit, p.unitCode)}</div>
                      <div className="text-xs text-muted-foreground">mín. {qty(p.minStock, p.factor, p.baseUnit, p.unitCode)}</div>
                    </Td>
                    <Td>
                      <Badge tone={STOCK_TONE[p.status]}>{STOCK_LABEL[p.status]}</Badge>
                    </Td>
                    <Td className="whitespace-nowrap text-right tabular-nums">{money(p.costValue)}</Td>
                    <Td className="whitespace-nowrap text-right tabular-nums">
                      <div>{money(p.saleValue)}</div>
                      <div className={cn('text-xs text-muted-foreground xl:hidden', p.margin < 0 && 'text-destructive')}>margen {money(p.margin)}</div>
                    </Td>
                    <Td className={cn('hidden whitespace-nowrap text-right tabular-nums xl:table-cell', p.margin < 0 && 'text-destructive')}>{money(p.margin)}</Td>
                    <Td className="whitespace-nowrap text-right tabular-nums">{p.expiringQty > 0 ? qty(p.expiringQty, p.factor, p.baseUnit, p.unitCode) : '—'}</Td>
                    <Td className={cn('whitespace-nowrap text-right tabular-nums', p.expiredQty > 0 && 'text-destructive')}>
                      {p.expiredQty > 0 ? qty(p.expiredQty, p.factor, p.baseUnit, p.unitCode) : '—'}
                    </Td>
                  </Tr>
                ))}
              </TBody>
            </Table>
          </Card>
        </>
      )}
    </>
  )
}

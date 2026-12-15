import { AlertTriangle, Boxes, CalendarClock, Package, PackageX, ReceiptText, ShoppingCart, TrendingDown, Wallet } from 'lucide-react'
import type { ComponentType } from 'react'
import type { LowStockDto } from '@shared/types'
import { useSession } from '@/app/session'
import type { PageId, PageProps } from '@/app/Shell'
import { Button } from '@/components/ui/button'
import { Alert, Card, CardHeader, Kpi, LoadingState, PageHeader } from '@/components/ui/primitives'
import { api, call } from '@/lib/api'
import { useLoad } from '@/lib/hooks'
import { qty } from '@/lib/utils'
import { InventoryAlertsPanel } from './inventory/InventoryAlertsPanel'
import type { PermissionKey } from '@shared/permissions'

const QUICK: Array<{ id: PageId; label: string; hint: string; icon: ComponentType<{ className?: string }>; anyOf: PermissionKey[] }> = [
  { id: 'pos', label: 'Punto de venta', hint: 'Cobrar una venta', icon: ShoppingCart, anyOf: ['sales.create'] },
  { id: 'cash', label: 'Caja', hint: 'Apertura, movimientos y corte', icon: Wallet, anyOf: ['cash.open', 'cash.movements', 'reports.global'] },
  { id: 'sales', label: 'Ventas', hint: 'Consultar, cancelar o devolver', icon: ReceiptText, anyOf: ['sales.create', 'reports.global', 'reports.own'] },
  { id: 'products', label: 'Productos', hint: 'Consultar precios y existencias', icon: Package, anyOf: ['products.view'] }
]

/** Cuántos productos lista la tarjeta; el resto se ve en Inventario › Alertas. */
const LOW_STOCK_PREVIEW = 6

/**
 * Bloque 4A: tarjeta accionable de stock mínimo (existencia vigente, sin lotes caducados, contra el mínimo)
 * con acceso directo a Inventario › Alertas.
 */
function LowStockCard({ items, onOpen }: { items: LowStockDto[]; onOpen: () => void }) {
  const shown = items.slice(0, LOW_STOCK_PREVIEW)
  return (
    <Card data-testid="low-stock-card" className={items.length > 0 ? 'border-warning/40' : undefined}>
      <CardHeader
        title={items.length > 0 ? `Stock mínimo: ${items.length} ${items.length === 1 ? 'producto' : 'productos'}` : 'Stock mínimo'}
        description={items.length > 0 ? 'Existencia vigente (sin lotes caducados) igual o por debajo del mínimo.' : 'Ningún producto está en su mínimo.'}
        actions={
          <Button size="sm" variant={items.length > 0 ? 'default' : 'outline'} onClick={onOpen}>
            <Boxes /> Ir a Inventario
          </Button>
        }
      />
      {shown.length > 0 && (
        <ul className="divide-y border-t text-sm" aria-label="Productos en stock mínimo">
          {shown.map((l) => (
            <li key={l.productId} className="flex items-center justify-between gap-3 px-5 py-2">
              <span className="min-w-0 truncate">
                <span className="font-medium">{l.productName}</span> <span className="text-xs text-muted-foreground">{l.internalCode}</span>
              </span>
              <span className="shrink-0 tabular-nums">
                <span className={l.stock <= 0 ? 'font-semibold text-destructive' : 'font-semibold text-warning-strong'}>{qty(l.stock, l.factor, l.baseUnit)}</span>
                <span className="text-muted-foreground"> / mín. {qty(l.minStock, l.factor, l.baseUnit)}</span>
              </span>
            </li>
          ))}
          {items.length > shown.length && (
            <li className="px-5 py-2 text-xs text-muted-foreground">y {items.length - shown.length} más en Inventario › Alertas</li>
          )}
        </ul>
      )}
    </Card>
  )
}

export function DashboardPage({ navigate }: PageProps) {
  const { session, can } = useSession()
  const canInventory = can('inventory.view')
  const alerts = useLoad(() => (canInventory ? call(api().inventory.alerts()) : Promise.resolve(null)), [canInventory])
  const a = alerts.data
  const quick = QUICK.filter((q) => q.anyOf.some((p) => can(p)))

  return (
    <div className="space-y-5">
      <PageHeader title={`Hola, ${session?.fullName.split(' ')[0] ?? ''}`} description="Resumen del inventario y accesos rápidos." />
      {quick.length > 0 && (
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          {quick.map((q) => (
            <button
              key={q.id}
              type="button"
              onClick={() => navigate(q.id)}
              className="group flex items-center gap-3 rounded-lg border bg-card p-4 text-left shadow-card transition-colors hover:border-primary hover:bg-primary-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-primary-soft text-primary group-hover:bg-primary group-hover:text-white">
                <q.icon className="size-5" aria-hidden />
              </span>
              <span className="min-w-0">
                <span className="block font-semibold">{q.label}</span>
                <span className="block truncate text-xs text-muted-foreground">{q.hint}</span>
              </span>
            </button>
          ))}
        </div>
      )}
      {canInventory && alerts.loading && !a && <LoadingState label="Revisando el inventario…" />}
      {canInventory && alerts.error && <Alert>{alerts.error}</Alert>}
      {canInventory && a && (
        <>
          <LowStockCard items={a.lowStock} onOpen={() => navigate('inventory', { inventoryTab: 'alerts' })} />
          <div className="grid grid-cols-4 gap-3">
            <Kpi icon={TrendingDown} label="Inventario bajo" value={a.lowStock.length} accent={a.lowStock.length ? 'warning' : 'neutral'} hint="Productos bajo el mínimo" />
            <Kpi
              icon={CalendarClock}
              label={`Caducan en ${a.expiryAlertDays} días`}
              value={a.expiringSoon.length}
              accent={a.expiringSoon.length ? 'warning' : 'neutral'}
              hint="Lotes por vencer"
            />
            <Kpi icon={AlertTriangle} label="Lotes caducados" value={a.expired.length} accent={a.expired.length ? 'danger' : 'neutral'} hint="Retirar de venta" />
            <Kpi icon={PackageX} label="Lotes agotados" value={a.depleted.length} hint="Sin existencia" />
          </div>
          <InventoryAlertsPanel alerts={a} />
        </>
      )}
      {!canInventory && quick.length === 0 && (
        <Card>
          <CardHeader title="Sin accesos disponibles" description="Tu rol no tiene pantallas operativas asignadas. Pide a un administrador que revise tus permisos." />
        </Card>
      )}
    </div>
  )
}

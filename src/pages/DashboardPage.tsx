import { AlertTriangle, CalendarClock, PackageX, TrendingDown } from 'lucide-react'
import type { ComponentType } from 'react'
import { useSession } from '@/app/session'
import type { PageProps } from '@/app/Shell'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, PageHeader } from '@/components/ui/primitives'
import { api, call } from '@/lib/api'
import { useLoad } from '@/lib/hooks'
import { InventoryAlertsPanel } from './inventory/InventoryAlertsPanel'

export function DashboardPage({ navigate }: PageProps) {
  const { session, can } = useSession()
  const canInventory = can('inventory.view')
  const alerts = useLoad(() => (canInventory ? call(api().inventory.alerts()) : Promise.resolve(null)), [canInventory])
  const a = alerts.data

  return (
    <div>
      <PageHeader title={`Hola, ${session?.fullName.split(' ')[0] ?? ''}`} description="Resumen del inventario y accesos rápidos." />
      {canInventory && a && (
        <div className="mb-6 grid grid-cols-4 gap-4">
          <Stat icon={TrendingDown} label="Inventario bajo" value={a.lowStock.length} tone="warning" />
          <Stat icon={CalendarClock} label={`Caducan en ${a.expiryAlertDays} días`} value={a.expiringSoon.length} tone="warning" />
          <Stat icon={AlertTriangle} label="Lotes caducados" value={a.expired.length} tone="danger" />
          <Stat icon={PackageX} label="Lotes agotados" value={a.depleted.length} tone="muted" />
        </div>
      )}
      {canInventory && a && <InventoryAlertsPanel alerts={a} />}
      {!canInventory && (
        <Card>
          <CardHeader title="Accesos rápidos" />
          <div className="flex gap-2 p-5">
            {can('products.view') && <Button onClick={() => navigate('products')}>Consultar productos</Button>}
          </div>
        </Card>
      )}
    </div>
  )
}

function Stat({ icon: Icon, label, value, tone }: { icon: ComponentType<{ className?: string }>; label: string; value: number; tone: 'warning' | 'danger' | 'muted' }) {
  const color = value === 0 ? 'text-muted-foreground' : tone === 'danger' ? 'text-destructive' : tone === 'warning' ? 'text-[oklch(0.55_0.14_70)]' : 'text-foreground'
  return (
    <Card className="p-4">
      <div className="flex items-center justify-between text-sm text-muted-foreground">
        {label}
        <Icon className="size-4" />
      </div>
      <div className={`mt-2 text-3xl font-semibold ${color}`}>{value}</div>
    </Card>
  )
}

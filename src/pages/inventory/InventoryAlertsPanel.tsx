import type { ReactNode } from 'react'
import type { AlertBatchDto, InventoryAlerts } from '@shared/types'
import { CheckCircle2 } from 'lucide-react'
import { Badge, Card, CardHeader, EmptyRow, Table, TBody, Td, Th, THead, Tr } from '@/components/ui/primitives'
import { formatDate, qty } from '@/lib/utils'

/** RF-006 / RF-007: inventario bajo, próximos a caducar, caducados y agotados. */
export function InventoryAlertsPanel({ alerts }: { alerts: InventoryAlerts }) {
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <Card>
        <CardHeader title="Inventario bajo" description="Existencia menor o igual a la mínima." />
        <Table>
          <THead>
            <Tr>
              <Th>Producto</Th>
              <Th className="text-right">Existencia</Th>
              <Th className="text-right">Mínimo</Th>
            </Tr>
          </THead>
          <TBody>
            {alerts.lowStock.length === 0 && (
              <EmptyRow colSpan={3} icon={CheckCircle2}>
                Sin productos con inventario bajo.
              </EmptyRow>
            )}
            {alerts.lowStock.map((l) => (
              <Tr key={l.productId}>
                <Td>
                  {l.productName} <span className="text-xs text-muted-foreground">{l.internalCode}</span>
                </Td>
                <Td className="text-right font-medium">{qty(l.stock, l.factor, l.baseUnit)}</Td>
                <Td className="text-right text-muted-foreground">{qty(l.minStock, l.factor, l.baseUnit)}</Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      </Card>
      <BatchAlertCard
        title={`Próximos a caducar (${alerts.expiryAlertDays} días)`}
        rows={alerts.expiringSoon}
        empty="Ningún lote caduca pronto."
        badge={(b) => <Badge tone="warning">{b.daysToExpire === 0 ? 'Hoy' : `${b.daysToExpire} días`}</Badge>}
      />
      <BatchAlertCard
        title="Caducados (solo merma)"
        rows={alerts.expired}
        empty="Sin lotes caducados con existencia."
        badge={() => <Badge tone="danger">Caducado</Badge>}
      />
      <BatchAlertCard title="Lotes agotados recientes" rows={alerts.depleted} empty="Sin lotes agotados." badge={() => <Badge tone="muted">Agotado</Badge>} />
    </div>
  )
}

function BatchAlertCard({ title, rows, empty, badge }: { title: string; rows: AlertBatchDto[]; empty: string; badge: (b: AlertBatchDto) => ReactNode }) {
  return (
    <Card>
      <CardHeader title={title} />
      <Table>
        <THead>
          <Tr>
            <Th>Producto</Th>
            <Th>Lote</Th>
            <Th>Caduca</Th>
            <Th className="text-right">Disponible</Th>
            <Th />
          </Tr>
        </THead>
        <TBody>
          {rows.length === 0 && (
            <EmptyRow colSpan={5} icon={CheckCircle2}>
              {empty}
            </EmptyRow>
          )}
          {rows.map((b) => (
            <Tr key={b.batchId}>
              <Td>{b.productName}</Td>
              <Td className="text-muted-foreground">{b.lotNumber ?? `#${b.batchId}`}</Td>
              <Td>{formatDate(b.expiresAt)}</Td>
              <Td className="text-right">{qty(b.qtyAvailable, b.factor, b.baseUnit)}</Td>
              <Td className="text-right">{badge(b)}</Td>
            </Tr>
          ))}
        </TBody>
      </Table>
    </Card>
  )
}

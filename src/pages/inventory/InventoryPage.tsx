import { useState } from 'react'
import type { BatchDto, ProductDto } from '@shared/types'
import { toBaseQty } from '@shared/units'
import { useSession } from '@/app/session'
import { useStockAlerts } from '@/app/stock-alerts'
import type { PageProps } from '@/app/Shell'
import { ProductPicker } from '@/components/ProductPicker'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Boxes, History } from 'lucide-react'
import { Alert, Badge, Card, CardHeader, EmptyRow, EmptyState, Field, Input, LoadingState, PageHeader, Select, Table, TBody, Td, Th, THead, Tr } from '@/components/ui/primitives'
import { api, call } from '@/lib/api'
import { useAction, useLoad } from '@/lib/hooks'
import { cn, formatDate, formatDateTime, money, qty } from '@/lib/utils'
import { InventoryAlertsPanel } from './InventoryAlertsPanel'

const MOVEMENT_LABEL: Record<string, string> = {
  receipt: 'Entrada',
  sale: 'Venta',
  cancel: 'Cancelación',
  refund: 'Devolución',
  adjust_in: 'Ajuste +',
  adjust_out: 'Ajuste −',
  waste: 'Merma'
}

export function InventoryPage({ navigate, intent }: PageProps) {
  const { can } = useSession()
  // Bloque 4A: el aviso de stock bajo abre directo la pestaña de alertas.
  const [tab, setTab] = useState<'product' | 'alerts' | 'movements'>(intent?.inventoryTab ?? 'product')
  const [product, setProduct] = useState<ProductDto | null>(null)

  return (
    <div>
      <PageHeader
        title="Inventario y lotes"
        description="La existencia es la suma de los lotes activos. Perecederos por FEFO, el resto por FIFO."
        actions={can('inventory.receive') && <Button onClick={() => navigate('receipt')}>Entrada de mercancía</Button>}
      />
      <div className="mb-4 flex gap-1 rounded-lg bg-muted p-1 text-sm">
        {(
          [
            ['product', 'Lotes por producto'],
            ['alerts', 'Alertas'],
            ['movements', 'Movimientos recientes']
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={tab === id}
            onClick={() => setTab(id)}
            className={cn(
              'flex-1 rounded-md px-3 py-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              tab === id ? 'bg-card font-medium text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
            )}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === 'product' && (
        <>
          <Card className="mb-4 p-4">
            <ProductPicker onPick={setProduct} autoFocus />
          </Card>
          {product ? (
            <ProductBatches product={product} />
          ) : (
            <Card>
              <EmptyState icon={Boxes} title="Elige un producto para ver sus lotes." />
            </Card>
          )}
        </>
      )}
      {tab === 'alerts' && <AlertsTab />}
      {tab === 'movements' && <MovementsTable productId={null} />}
    </div>
  )
}

function AlertsTab() {
  const alerts = useLoad(() => call(api().inventory.alerts()), [])
  if (alerts.error) return <Alert>{alerts.error}</Alert>
  return alerts.data ? <InventoryAlertsPanel alerts={alerts.data} /> : <LoadingState label="Revisando alertas…" />
}

function ProductBatches({ product }: { product: ProductDto }) {
  const { can } = useSession()
  const stockAlerts = useStockAlerts()
  const [includeClosed, setIncludeClosed] = useState(false)
  const [adjusting, setAdjusting] = useState<BatchDto | null>(null)
  const [version, setVersion] = useState(0)
  const batches = useLoad(() => call(api().inventory.batches({ productId: product.id, includeClosed })), [product.id, includeClosed, version])
  const stock = (batches.data ?? []).filter((b) => b.status === 'active').reduce((s, b) => s + b.qtyAvailable, 0)

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader
          title={product.name}
          description={`${product.internalCode} · existencia ${qty(stock, product.factor, product.baseUnit, product.unitCode)} · mínimo ${qty(product.minStock, product.factor, product.baseUnit, product.unitCode)}`}
          actions={
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" className="size-4" checked={includeClosed} onChange={(e) => setIncludeClosed(e.target.checked)} />
              Ver agotados y dados de baja
            </label>
          }
        />
        <Table>
          <THead>
            <Tr>
              <Th>Lote</Th>
              <Th>Ingreso</Th>
              <Th>Caducidad</Th>
              <Th className="text-right">Recibido</Th>
              <Th className="text-right">Disponible</Th>
              <Th className="text-right">Costo/{product.unitCode}</Th>
              <Th>Estado</Th>
              <Th />
            </Tr>
          </THead>
          <TBody>
            {batches.data?.length === 0 && (
              <EmptyRow colSpan={8} icon={Boxes}>
                Sin lotes. Registra una entrada de mercancía.
              </EmptyRow>
            )}
            {batches.data?.map((b) => (
              <Tr key={b.id}>
                <Td>{b.lotNumber ?? <span className="text-muted-foreground">#{b.id}</span>}</Td>
                <Td>{formatDateTime(b.receivedAt)}</Td>
                <Td>{formatDate(b.expiresAt)}</Td>
                <Td className="text-right">{qty(b.qtyReceived, product.factor, product.baseUnit, product.unitCode)}</Td>
                <Td className="text-right font-medium">{qty(b.qtyAvailable, product.factor, product.baseUnit, product.unitCode)}</Td>
                <Td className="text-right">{money(b.unitCost)}</Td>
                <Td>
                  {b.status === 'written_off' ? (
                    <Badge tone="muted">Dado de baja</Badge>
                  ) : b.status === 'depleted' ? (
                    <Badge tone="muted">Agotado</Badge>
                  ) : b.isExpired ? (
                    <Badge tone="danger">Caducado</Badge>
                  ) : (
                    <Badge tone="success">Activo</Badge>
                  )}
                </Td>
                <Td className="text-right">
                  {can('inventory.adjust') && b.status !== 'written_off' && (
                    <Button size="sm" variant="outline" onClick={() => setAdjusting(b)}>
                      Ajustar
                    </Button>
                  )}
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      </Card>
      <MovementsTable productId={product.id} version={version} />
      {adjusting && (
        <AdjustDialog
          batch={adjusting}
          product={product}
          onClose={(changed) => {
            setAdjusting(null)
            if (changed) {
              setVersion((v) => v + 1)
              // Bloque 4A: un ajuste o merma puede cambiar el contador de stock bajo de la barra superior.
              stockAlerts.refresh()
            }
          }}
        />
      )}
    </div>
  )
}

/** RN-016: ajuste o merma con motivo obligatorio. Un lote caducado solo admite merma. */
function AdjustDialog({ batch, product, onClose }: { batch: BatchDto; product: ProductDto; onClose: (changed: boolean) => void }) {
  const [type, setType] = useState<'adjust_in' | 'adjust_out' | 'waste'>(batch.isExpired ? 'waste' : 'adjust_out')
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [qtyError, setQtyError] = useState<string>()
  const { busy, fields, message, run } = useAction()

  const submit = async () => {
    const base = toBaseQty(amount, product.factor)
    if (base === null) return setQtyError(product.factor === 1 ? 'Piezas enteras mayores que cero' : 'Cantidad inválida (máximo 3 decimales)')
    setQtyError(undefined)
    const r = await run(() => call(api().inventory.adjust({ batchId: batch.id, type, qty: base, reason })), 'Movimiento registrado')
    if (r) onClose(true)
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose(false)}
      title="Ajuste de inventario"
      description={`${product.name} · lote ${batch.lotNumber ?? `#${batch.id}`} · disponible ${qty(batch.qtyAvailable, product.factor, product.baseUnit, product.unitCode)}`}
      footer={
        <>
          <Button variant="outline" onClick={() => onClose(false)}>
            Cancelar
          </Button>
          <Button variant={type === 'adjust_in' ? 'default' : 'destructive'} onClick={submit} disabled={busy || reason.trim().length < 3}>
            Registrar
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {message && <Alert>{message}</Alert>}
        <Field label="Tipo de movimiento">
          <Select value={type} onChange={(e) => setType(e.target.value as typeof type)}>
            {!batch.isExpired && <option value="adjust_out">Ajuste de salida (faltante en conteo)</option>}
            <option value="waste">Merma (dañado, caducado, robado)</option>
            <option value="adjust_in">Ajuste de entrada (sobrante, sin superar lo recibido)</option>
          </Select>
        </Field>
        <Field label={`Cantidad (${product.unitCode})`} error={qtyError ?? fields.qty}>
          <Input autoFocus value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" />
        </Field>
        <Field label="Motivo" error={fields.reason} hint="Obligatorio; queda en la auditoría.">
          <Input value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      </div>
    </Dialog>
  )
}

function MovementsTable({ productId, version = 0 }: { productId: number | null; version?: number }) {
  const movements = useLoad(() => call(api().inventory.movements({ productId, limit: 100 })), [productId, version])
  return (
    <Card>
      <CardHeader title={productId ? 'Movimientos del producto' : 'Movimientos recientes'} />
      {movements.error && (
        <div className="p-4">
          <Alert>{movements.error}</Alert>
        </div>
      )}
      <Table>
        <THead>
          <Tr>
            <Th>Fecha</Th>
            {!productId && <Th>Producto</Th>}
            <Th>Tipo</Th>
            <Th>Lote</Th>
            <Th className="text-right">Cantidad</Th>
            <Th>Motivo</Th>
            <Th>Usuario</Th>
          </Tr>
        </THead>
        <TBody>
          {movements.data?.length === 0 && (
            <EmptyRow colSpan={7} icon={History}>
              Sin movimientos.
            </EmptyRow>
          )}
          {movements.data?.map((m) => (
            <Tr key={m.id}>
              <Td className="whitespace-nowrap">{formatDateTime(m.createdAt)}</Td>
              {!productId && <Td>{m.productName}</Td>}
              <Td>{MOVEMENT_LABEL[m.type] ?? m.type}</Td>
              <Td className="text-muted-foreground">{m.lotNumber ?? (m.batchId ? `#${m.batchId}` : '—')}</Td>
              <Td className={cn('text-right font-medium', m.qtyDelta < 0 ? 'text-destructive' : 'text-success')}>
                {m.qtyDelta > 0 ? '+' : ''}
                {qty(m.qtyDelta, m.factor, m.baseUnit)}
              </Td>
              <Td className="text-muted-foreground">{m.reason ?? '—'}</Td>
              <Td>{m.userName}</Td>
            </Tr>
          ))}
        </TBody>
      </Table>
    </Card>
  )
}

import { useState, type FormEvent } from 'react'
import { Ban, Printer, ReceiptText, Search, Undo2 } from 'lucide-react'
import type { PaymentsInput } from '@shared/schemas'
import type { SaleDto, SaleSummaryDto } from '@shared/types'
import type { PageProps } from '@/app/Shell'
import { useSession } from '@/app/session'
import { TicketPreview } from '@/components/TicketPreview'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Alert, Badge, Card, EmptyRow, Field, FilterBar, Input, PageHeader, Select, Table, TBody, Td, Th, THead, Tr } from '@/components/ui/primitives'
import { api, call, errorMessage } from '@/lib/api'
import { useLoad } from '@/lib/hooks'
import { formatDateTime, money, qty } from '@/lib/utils'
import { PaymentDialog } from '@/pages/pos/PaymentDialog'
import { CancelSaleDialog, RefundDialog } from './RefundDialogs'

const STATUS: Record<SaleSummaryDto['status'], { label: string; tone: 'success' | 'warning' | 'danger' | 'muted' }> = {
  held: { label: 'En espera', tone: 'muted' },
  completed: { label: 'Pagada', tone: 'success' },
  cancelled: { label: 'Cancelada', tone: 'danger' },
  partially_refunded: { label: 'Devolución parcial', tone: 'warning' },
  refunded: { label: 'Devuelta', tone: 'danger' }
}

export function SaleStatus({ sale }: { sale: SaleSummaryDto }) {
  if (sale.balanceDue > 0) return <Badge tone="danger">Saldo {money(sale.balanceDue)}</Badge>
  if (sale.hasPendingTransfer) return <Badge tone="warning">Transferencia pendiente</Badge>
  const s = STATUS[sale.status]
  return <Badge tone={s.tone}>{s.label}</Badge>
}

/** Ventas de la sesión de caja: detalle, reimpresión de ticket y cobro de saldos. */
export function SalesPage(_props: PageProps) {
  const { can } = useSession()
  const [registerId, setRegisterId] = useState<number | null>(null)
  const registers = useLoad(() => (can('cash.open') || can('reports.global') ? call(api().cash.list({ limit: 30 })) : Promise.resolve([])), [])
  const sales = useLoad(() => call(api().sales.list({ cashRegisterId: registerId })), [registerId])
  const [detailId, setDetailId] = useState<number | null>(null)
  const [folio, setFolio] = useState('')
  const [findError, setFindError] = useState<string | null>(null)

  const findByFolio = async (e?: FormEvent) => {
    e?.preventDefault()
    if (!folio.trim()) return
    setFindError(null)
    try {
      const found = await call(api().sales.findByFolio({ folio: folio.trim() }))
      setDetailId(found.id)
      setFolio('')
    } catch (err) {
      setFindError(errorMessage(err))
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Ventas"
        description={can('reports.global') ? 'Todas las ventas de la sesión de caja.' : 'Tus ventas de la sesión de caja.'}
      />
      <FilterBar>
            <form onSubmit={(e) => void findByFolio(e)} className="flex items-end gap-2">
              <Field label="Folio">
              <Input
                aria-label="Buscar venta por folio"
                placeholder="Folio (V-000123)"
                value={folio}
                onChange={(e) => setFolio(e.target.value)}
                className="w-44 tabular-nums"
              />
              </Field>
              <Button type="submit" variant="outline" disabled={!folio.trim()}>
                <Search /> Buscar
              </Button>
            </form>
            {(registers.data?.length ?? 0) > 0 && (
              <Field label="Sesión de caja" className="ml-auto">
              <Select value={registerId ?? ''} onChange={(e) => setRegisterId(e.target.value ? Number(e.target.value) : null)} className="w-72">
                <option value="">Caja abierta</option>
                {registers.data!.map((r) => (
                  <option key={r.id} value={r.id}>
                    #{r.id} · {formatDateTime(r.openedAt)} {r.status === 'open' ? '(abierta)' : ''}
                  </option>
                ))}
              </Select>
              </Field>
            )}
      </FilterBar>
      {findError && <Alert>{findError}</Alert>}
      {sales.error && <Alert>{sales.error}</Alert>}
      <Card>
        <Table>
          <THead>
            <Tr>
              <Th>Folio</Th>
              <Th>Hora</Th>
              <Th>Vendedor</Th>
              <Th className="text-right">Artículos</Th>
              <Th className="text-right">Total</Th>
              <Th>Estado</Th>
              <Th />
            </Tr>
          </THead>
          <TBody>
            {sales.data?.length === 0 && (
              <EmptyRow colSpan={7} icon={ReceiptText}>
                Sin ventas en esta sesión de caja.
              </EmptyRow>
            )}
            {sales.data?.map((s) => (
              <Tr key={s.id}>
                <Td className="font-medium">{s.folio}</Td>
                <Td>{formatDateTime(s.completedAt)}</Td>
                <Td>{s.userName}</Td>
                <Td className="text-right">{s.itemCount}</Td>
                <Td className="text-right tabular-nums">{money(s.total)}</Td>
                <Td>
                  <SaleStatus sale={s} />
                </Td>
                <Td className="text-right">
                  <Button size="sm" variant="ghost" onClick={() => setDetailId(s.id)}>
                    Ver
                  </Button>
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      </Card>
      <SaleDetailDialog saleId={detailId} onClose={() => setDetailId(null)} onChanged={() => void sales.reload()} />
    </div>
  )
}

function SaleDetailDialog({ saleId, onClose, onChanged }: { saleId: number | null; onClose: () => void; onChanged: () => void }) {
  const { can } = useSession()
  const detail = useLoad(async () => {
    if (saleId === null) return null
    const [sale, preview, openRegister] = await Promise.all([
      call(api().sales.get({ saleId })),
      call(api().tickets.preview({ saleId })),
      // UX-S3-001: solo se cancela en la caja abierta (RN-026). Si no se puede consultar, no se ofrece.
      call(api().cash.current()).catch(() => null)
    ])
    return { sale, html: preview.html, openRegisterId: openRegister?.id ?? null }
  }, [saleId])
  const [message, setMessage] = useState<string | null>(null)
  const [collecting, setCollecting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [payError, setPayError] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [refunding, setRefunding] = useState(false)
  const sale: SaleDto | undefined = detail.data?.sale
  const canCancel = !!sale && sale.status === 'completed' && detail.data?.openRegisterId === sale.cashRegisterId
  const canRefund =
    !!sale &&
    (sale.status === 'completed' || sale.status === 'partially_refunded') &&
    sale.balanceDue === 0 &&
    !sale.hasPendingTransfer &&
    sale.lines.some((l) => l.qtyRefunded < l.qty)

  const afterChange = async () => {
    setCancelling(false)
    setRefunding(false)
    await detail.reload()
    onChanged()
  }

  const reprint = async () => {
    if (!sale) return
    setMessage(null)
    try {
      await call(api().tickets.print({ saleId: sale.id, reprint: true }))
    } catch (e) {
      setMessage(errorMessage(e))
    }
  }

  const collect = async (payments: PaymentsInput) => {
    if (!sale) return
    setBusy(true)
    setPayError(null)
    try {
      await call(api().sales.collectBalance({ saleId: sale.id, payments }))
      setCollecting(false)
      await detail.reload()
      onChanged()
    } catch (e) {
      setPayError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={saleId !== null}
      onOpenChange={(o) => !o && onClose()}
      title={sale ? `Venta ${sale.folio}` : 'Venta'}
      className="max-w-4xl"
      footer={
        sale && (
          <>
            {canCancel && (
              <Button variant="ghost" className="mr-auto text-destructive" onClick={() => setCancelling(true)}>
                <Ban /> Cancelar venta
              </Button>
            )}
            {canRefund && (
              <Button variant="outline" onClick={() => setRefunding(true)}>
                <Undo2 /> Devolución
              </Button>
            )}
            {sale.balanceDue > 0 && <Button onClick={() => setCollecting(true)}>Cobrar saldo de {money(sale.balanceDue)}</Button>}
            <Button variant="outline" onClick={() => void reprint()}>
              <Printer /> Reimprimir ticket
            </Button>
          </>
        )
      }
    >
      {detail.error && <Alert>{detail.error}</Alert>}
      {message && <Alert>{message}</Alert>}
      {sale && detail.data && (
        <div className="grid grid-cols-[1fr_auto] gap-4">
          <div className="space-y-3">
            <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
              <span>Vendedor: {sale.userName}</span>
              <span>{formatDateTime(sale.completedAt)}</span>
              {sale.authorizedByName && <span>Autorizó: {sale.authorizedByName}</span>}
              <SaleStatus sale={sale} />
            </div>
            {sale.status === 'cancelled' && (
              <Alert tone="warning">
                Cancelada {formatDateTime(sale.cancelledAt)} por {sale.cancelledByName}: {sale.cancelReason}
              </Alert>
            )}
            <Table>
              <THead>
                <Tr>
                  <Th>Producto</Th>
                  <Th className="text-right">Cantidad</Th>
                  <Th className="text-right">Precio</Th>
                  <Th className="text-right">Desc.</Th>
                  <Th className="text-right">Importe</Th>
                </Tr>
              </THead>
              <TBody>
                {sale.lines.map((l) => (
                  <Tr key={l.id}>
                    <Td>
                      {l.productName} {l.priceType === 'wholesale' && <Badge tone="muted">Mayoreo</Badge>}
                    </Td>
                    <Td className="text-right">
                      {qty(l.qty, l.factor, l.baseUnit)}
                      {l.qtyRefunded > 0 && (
                        <span className="block text-xs text-muted-foreground">devuelto {qty(l.qtyRefunded, l.factor, l.baseUnit)}</span>
                      )}
                    </Td>
                    <Td className="text-right tabular-nums">{money(l.unitPrice)}</Td>
                    <Td className="text-right tabular-nums">{l.discountAmount ? `-${money(l.discountAmount)}` : ''}</Td>
                    <Td className="text-right tabular-nums">{money(l.lineTotal)}</Td>
                  </Tr>
                ))}
              </TBody>
            </Table>
            <Table>
              <THead>
                <Tr>
                  <Th>Pago</Th>
                  <Th>Detalle</Th>
                  <Th>Estado</Th>
                  <Th className="text-right">Importe</Th>
                </Tr>
              </THead>
              <TBody>
                {sale.payments.length === 0 && <EmptyRow colSpan={4}>Sin pagos (total cero).</EmptyRow>}
                {sale.payments.map((p) => (
                  <Tr key={p.id}>
                    <Td>{p.method === 'cash' ? 'Efectivo' : 'Transferencia'}</Td>
                    <Td className="text-xs text-muted-foreground">
                      {p.method === 'cash'
                        ? `Recibido ${money(p.receivedAmount ?? 0)} · cambio ${money(p.changeAmount ?? 0)}`
                        : `Ref. ${p.bankReference} · ${formatDateTime(p.transferAt)}`}
                    </Td>
                    <Td>
                      {p.status === 'confirmed' ? (
                        <Badge tone="success">Confirmado</Badge>
                      ) : p.status === 'pending' ? (
                        <Badge tone="warning">Pendiente</Badge>
                      ) : (
                        <Badge tone="danger">Rechazado</Badge>
                      )}
                    </Td>
                    <Td className="text-right tabular-nums">{money(p.amount)}</Td>
                  </Tr>
                ))}
              </TBody>
            </Table>
            {sale.refunds.length > 0 && (
              <Table>
                <THead>
                  <Tr>
                    <Th>Devolución</Th>
                    <Th>Productos</Th>
                    <Th>Por</Th>
                    <Th className="text-right">Importe</Th>
                  </Tr>
                </THead>
                <TBody>
                  {sale.refunds.map((r) => (
                    <Tr key={r.id}>
                      <Td className="text-xs">
                        {formatDateTime(r.createdAt)}
                        <span className="block text-muted-foreground">
                          {r.userName}
                          {r.authorizedByName ? ` · autorizó ${r.authorizedByName}` : ''}
                        </span>
                      </Td>
                      <Td className="text-xs">
                        {r.items.map((i, idx) => (
                          <span key={idx} className="block">
                            {i.productName} · {qty(i.qty, i.factor, i.baseUnit)} {i.restock ? '' : '(merma)'}
                          </span>
                        ))}
                        <span className="block text-muted-foreground">{r.reason}</span>
                      </Td>
                      <Td>{r.method === 'cash' ? 'Efectivo' : 'Transferencia'}</Td>
                      <Td className="text-right tabular-nums">-{money(r.total)}</Td>
                    </Tr>
                  ))}
                </TBody>
              </Table>
            )}
          </div>
          <TicketPreview html={detail.data.html} />
        </div>
      )}
      {sale && (
        <PaymentDialog
          open={collecting}
          title="Cobrar saldo"
          total={sale.balanceDue}
          canConfirmTransfers={can('payments.verify')}
          busy={busy}
          error={payError}
          onClose={() => setCollecting(false)}
          onSubmit={(p) => void collect(p)}
        />
      )}
      {sale && (
        <CancelSaleDialog
          sale={sale}
          open={cancelling}
          onClose={() => setCancelling(false)}
          onCancel={(input) => call(api().sales.cancel({ saleId: sale.id, ...input }))}
          onDone={() => void afterChange()}
        />
      )}
      {sale && (
        <RefundDialog
          sale={sale}
          open={refunding}
          onClose={() => setRefunding(false)}
          onRefund={(input) => call(api().sales.refund({ saleId: sale.id, ...input }))}
          onDone={() => void afterChange()}
        />
      )}
    </Dialog>
  )
}

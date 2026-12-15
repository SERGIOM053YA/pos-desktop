import { useState } from 'react'
import { History, PackagePlus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { centsToInput, parseMoney } from '@shared/money'
import type { ProductDto } from '@shared/types'
import { toBaseQty } from '@shared/units'
import type { PageProps } from '@/app/Shell'
import { useStockAlerts } from '@/app/stock-alerts'
import { ProductPicker } from '@/components/ProductPicker'
import { Button } from '@/components/ui/button'
import { Alert, Card, CardHeader, EmptyRow, Field, Input, PageHeader, Table, TBody, Td, Th, THead, Tr } from '@/components/ui/primitives'
import { api, call } from '@/lib/api'
import { useAction, useLoad } from '@/lib/hooks'
import { formatDateTime } from '@/lib/utils'

interface Line {
  key: number
  product: ProductDto
  qty: string
  unitCost: string
  lotNumber: string
  expiresAt: string
}

let nextKey = 1

/** RF-007 / CA-007: cada línea de la entrada crea un lote con su costo y, si aplica, caducidad. */
export function StockReceiptPage(_props: PageProps) {
  const [supplierName, setSupplierName] = useState('')
  const [notes, setNotes] = useState('')
  const [lines, setLines] = useState<Line[]>([])
  const [lineErrors, setLineErrors] = useState<Record<number, string>>({})
  const { busy, message, run } = useAction()
  const receipts = useLoad(() => call(api().inventory.receipts({ limit: 10 })), [])
  const stockAlerts = useStockAlerts()

  const add = (product: ProductDto) => {
    if (!product.isActive) return toast.warning('El producto está inactivo')
    setLines((ls) => [...ls, { key: nextKey++, product, qty: '', unitCost: product.purchasePriceRef ? centsToInput(product.purchasePriceRef) : '', lotNumber: '', expiresAt: '' }])
  }
  const update = (key: number, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)))

  const submit = async () => {
    const errors: Record<number, string> = {}
    const items = lines.map((l) => {
      const qty = toBaseQty(l.qty, l.product.factor)
      const unitCost = parseMoney(l.unitCost)
      if (qty === null) errors[l.key] = l.product.factor === 1 ? 'Cantidad: piezas enteras mayores que cero' : 'Cantidad inválida (máximo 3 decimales)'
      else if (unitCost === null) errors[l.key] = 'Costo inválido'
      else if (l.product.isPerishable && !l.expiresAt) errors[l.key] = 'Caducidad obligatoria para perecederos'
      return { productId: l.product.id, qty: qty ?? 0, unitCost: unitCost ?? 0, lotNumber: l.lotNumber || null, expiresAt: l.product.isPerishable ? l.expiresAt : null }
    })
    setLineErrors(errors)
    if (Object.keys(errors).length > 0) return
    const result = await run(() => call(api().inventory.receive({ supplierName: supplierName || null, notes: notes || null, items })))
    if (result) {
      toast.success(`Entrada ${result.folio} registrada con ${result.batchIds.length} lote(s)`)
      setLines([])
      setSupplierName('')
      setNotes('')
      void receipts.reload()
      // Bloque 4A: la entrada puede sacar productos del stock bajo.
      stockAlerts.refresh()
    }
  }

  return (
    <div>
      <PageHeader title="Entrada de mercancía" description="Cantidades en la unidad del producto (piezas, kg o litros). Costos por unidad, con IVA." />
      <Card className="mb-4">
        <div className="grid grid-cols-2 gap-4 p-5">
          <Field label="Proveedor (opcional)">
            <Input value={supplierName} onChange={(e) => setSupplierName(e.target.value)} />
          </Field>
          <Field label="Notas (opcional)">
            <Input value={notes} onChange={(e) => setNotes(e.target.value)} />
          </Field>
          <div className="col-span-2">
            <ProductPicker onPick={add} autoFocus />
          </div>
        </div>
        <Table>
          <THead>
            <Tr>
              <Th>Producto</Th>
              <Th className="w-32">Cantidad</Th>
              <Th className="w-36">Costo unitario</Th>
              <Th className="w-36">Lote (opcional)</Th>
              <Th className="w-44">Caducidad</Th>
              <Th className="w-12" />
            </Tr>
          </THead>
          <TBody>
            {lines.length === 0 && (
              <EmptyRow colSpan={6} icon={PackagePlus}>
                Busca o escanea productos para agregarlos.
              </EmptyRow>
            )}
            {lines.map((l) => (
              <Tr key={l.key}>
                <Td>
                  <div className="font-medium">{l.product.name}</div>
                  <div className="text-xs text-muted-foreground">
                    {l.product.internalCode} · por {l.product.unitName.toLowerCase()}
                  </div>
                  {lineErrors[l.key] && <div className="text-xs text-destructive">{lineErrors[l.key]}</div>}
                </Td>
                <Td>
                  <div className="flex items-center gap-1">
                    <Input value={l.qty} onChange={(e) => update(l.key, { qty: e.target.value })} inputMode="decimal" />
                    <span className="text-xs text-muted-foreground">{l.product.unitCode}</span>
                  </div>
                </Td>
                <Td>
                  <Input value={l.unitCost} onChange={(e) => update(l.key, { unitCost: e.target.value })} inputMode="decimal" placeholder="0.00" />
                </Td>
                <Td>
                  <Input value={l.lotNumber} onChange={(e) => update(l.key, { lotNumber: e.target.value })} />
                </Td>
                <Td>
                  {l.product.isPerishable ? (
                    <Input type="date" value={l.expiresAt} onChange={(e) => update(l.key, { expiresAt: e.target.value })} />
                  ) : (
                    <span className="text-xs text-muted-foreground">No perecedero</span>
                  )}
                </Td>
                <Td>
                  <Button size="icon" variant="ghost" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))} aria-label="Quitar">
                    <Trash2 />
                  </Button>
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
        <div className="flex items-center justify-between gap-4 border-t px-5 py-3">
          <div className="flex-1">{message && <Alert>{message}</Alert>}</div>
          <Button onClick={submit} disabled={busy || lines.length === 0}>
            Registrar entrada
          </Button>
        </div>
      </Card>

      <Card>
        <CardHeader title="Últimas entradas" />
        <Table>
          <THead>
            <Tr>
              <Th>Folio</Th>
              <Th>Fecha</Th>
              <Th>Proveedor</Th>
              <Th>Registró</Th>
              <Th className="text-right">Líneas</Th>
            </Tr>
          </THead>
          <TBody>
            {receipts.data?.length === 0 && (
              <EmptyRow colSpan={5} icon={History}>
                Sin entradas registradas.
              </EmptyRow>
            )}
            {receipts.data?.map((r) => (
              <Tr key={r.id}>
                <Td className="font-mono">{r.folio}</Td>
                <Td>{formatDateTime(r.receivedAt)}</Td>
                <Td>{r.supplierName ?? '—'}</Td>
                <Td>{r.userName}</Td>
                <Td className="text-right">{r.itemCount}</Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      </Card>
    </div>
  )
}

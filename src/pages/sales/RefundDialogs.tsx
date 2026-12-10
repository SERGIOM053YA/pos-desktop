import { useEffect, useState } from 'react'
import { refundAmount } from '@shared/refund'
import type { AuthorizationInput } from '@shared/schemas'
import type { SaleDto, SaleLineDto } from '@shared/types'
import { fromBaseQty, toBaseQty } from '@shared/units'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Alert, Field, Input, Select, Table, TBody, Td, Textarea, Th, THead, Tr } from '@/components/ui/primitives'
import { ApiError, errorMessage } from '@/lib/api'
import { money, qty } from '@/lib/utils'
import { AuthorizationDialog } from '@/pages/pos/dialogs'

/**
 * Ejecuta una operación que puede pedir autorización (RF-002): si Main responde AUTHORIZATION_REQUIRED,
 * muestra el diálogo de credenciales y reintenta con ellas.
 */
function useAuthorizedAction<T>(run: (authorization: AuthorizationInput | null) => Promise<T>, onDone: (result: T) => void) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [authReason, setAuthReason] = useState<string | null>(null)
  const [authError, setAuthError] = useState<string | null>(null)

  const execute = async (authorization: AuthorizationInput | null) => {
    setBusy(true)
    if (authorization) setAuthError(null)
    else setError(null)
    try {
      const result = await run(authorization)
      setAuthReason(null)
      onDone(result)
    } catch (e) {
      if (!authorization && e instanceof ApiError && e.code === 'AUTHORIZATION_REQUIRED') setAuthReason(e.message)
      else if (authorization) setAuthError(errorMessage(e))
      else setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  const reset = () => {
    setError(null)
    setAuthReason(null)
    setAuthError(null)
  }
  return { busy, error, authReason, authError, execute, reset, closeAuth: () => setAuthReason(null) }
}

/** Cancelación de la venta completa (RF-015, RN-026: solo en la misma sesión de caja). */
export function CancelSaleDialog({
  sale,
  open,
  onClose,
  onCancel,
  onDone
}: {
  sale: SaleDto
  open: boolean
  onClose: () => void
  onCancel: (input: { reason: string; authorization: AuthorizationInput | null }) => Promise<SaleDto>
  onDone: () => void
}) {
  const [reason, setReason] = useState('')
  const action = useAuthorizedAction((authorization) => onCancel({ reason: reason.trim(), authorization }), onDone)
  useEffect(() => {
    if (open) {
      setReason('')
      action.reset()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  const valid = reason.trim().length >= 3
  const transfers = sale.payments.filter((p) => p.method === 'transfer' && p.status === 'confirmed').reduce((s, p) => s + p.amount, 0)
  const cashBack = sale.payments.filter((p) => p.method === 'cash' && p.status === 'confirmed').reduce((s, p) => s + p.amount, 0)

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={`Cancelar venta ${sale.folio}`}
      description="Los productos regresan a sus lotes de origen y el cobro se revierte."
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={action.busy}>
            Volver
          </Button>
          <Button variant="destructive" onClick={() => void action.execute(null)} disabled={!valid || action.busy}>
            Cancelar venta
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {action.error && <Alert>{action.error}</Alert>}
        <div className="space-y-1 text-sm">
          {cashBack > 0 && <p>Entrega al cliente {money(cashBack)} en efectivo.</p>}
          {transfers > 0 && <p>Regresa {money(transfers)} por transferencia al cliente (fuera del sistema).</p>}
          {sale.hasPendingTransfer && <p>Las transferencias pendientes quedarán rechazadas.</p>}
        </div>
        <Field label="Motivo" error={reason && !valid ? 'Escribe al menos 3 caracteres' : undefined}>
          <Textarea autoFocus value={reason} onChange={(e) => setReason(e.target.value)} rows={3} maxLength={500} />
        </Field>
      </div>
      <AuthorizationDialog
        reason={action.authReason}
        busy={action.busy}
        error={action.authError}
        confirmLabel="Autorizar cancelación"
        onClose={action.closeAuth}
        onSubmit={(c) => void action.execute(c)}
      />
    </Dialog>
  )
}

interface RefundRow {
  text: string
  restock: boolean
}

const remainingQty = (l: SaleLineDto) => l.qty - l.qtyRefunded

/** Cantidad capturada en unidad comercial → unidad base, validada contra lo que queda por devolver. */
export function parseRefundQty(line: SaleLineDto, text: string): number | null | 'invalid' {
  if (!text.trim()) return null
  const value = toBaseQty(text, line.factor)
  if (value === null || value <= 0 || value > remainingQty(line)) return 'invalid'
  return value
}

/** Devolución total o parcial (RF-015): por línea, cantidad y si regresa a inventario o es merma. */
export function RefundDialog({
  sale,
  open,
  onClose,
  onRefund,
  onDone
}: {
  sale: SaleDto
  open: boolean
  onClose: () => void
  onRefund: (input: {
    lines: Array<{ saleDetailId: number; qty: number; restock: boolean }>
    method: 'cash' | 'transfer'
    reason: string
    authorization: AuthorizationInput | null
  }) => Promise<unknown>
  onDone: () => void
}) {
  const [rows, setRows] = useState<Record<number, RefundRow>>({})
  const [method, setMethod] = useState<'cash' | 'transfer'>('cash')
  const [reason, setReason] = useState('')
  const refundable = sale.lines.filter((l) => remainingQty(l) > 0)

  const parsed = refundable.map((line) => {
    const row = rows[line.id] ?? { text: '', restock: true }
    const value = parseRefundQty(line, row.text)
    const amount = typeof value === 'number' ? refundAmount(line.lineTotal, line.qty, line.qtyRefunded, line.refundedAmount, value) : 0
    return { line, row, value, amount }
  })
  const chosen = parsed.filter((p) => typeof p.value === 'number')
  const invalid = parsed.some((p) => p.value === 'invalid')
  const total = chosen.reduce((s, p) => s + p.amount, 0)
  const valid = chosen.length > 0 && !invalid && reason.trim().length >= 3 && total > 0

  const action = useAuthorizedAction(
    (authorization) =>
      onRefund({
        lines: chosen.map((p) => ({ saleDetailId: p.line.id, qty: p.value as number, restock: p.row.restock })),
        method,
        reason: reason.trim(),
        authorization
      }),
    onDone
  )
  useEffect(() => {
    if (open) {
      setRows({})
      setMethod('cash')
      setReason('')
      action.reset()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const update = (id: number, patch: Partial<RefundRow>) =>
    setRows((r) => ({ ...r, [id]: { ...(r[id] ?? { text: '', restock: true }), ...patch } }))

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={`Devolución de ${sale.folio}`}
      description="Captura lo que regresa el cliente. Si el producto no está en condiciones, desmarca «Regresa a inventario» y quedará como merma."
      className="max-w-3xl"
      footer={
        <>
          <span className="mr-auto self-center text-sm">
            A devolver: <strong className="tabular-nums">{money(total)}</strong>
          </span>
          <Button variant="outline" onClick={onClose} disabled={action.busy}>
            Volver
          </Button>
          <Button onClick={() => void action.execute(null)} disabled={!valid || action.busy}>
            Registrar devolución
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {action.error && <Alert>{action.error}</Alert>}
        <Table>
          <THead>
            <Tr>
              <Th>Producto</Th>
              <Th className="text-right">Queda</Th>
              <Th className="w-32">Devolver</Th>
              <Th>Regresa a inventario</Th>
              <Th className="text-right">Importe</Th>
            </Tr>
          </THead>
          <TBody>
            {parsed.map(({ line, row, value, amount }) => (
              <Tr key={line.id}>
                <Td>{line.productName}</Td>
                <Td className="text-right">{qty(remainingQty(line), line.factor, line.baseUnit)}</Td>
                <Td>
                  <div className="flex items-center gap-1">
                    <Input
                      aria-label={`Cantidad a devolver de ${line.productName}`}
                      value={row.text}
                      onChange={(e) => update(line.id, { text: e.target.value })}
                      inputMode="decimal"
                      className={value === 'invalid' ? 'border-destructive' : undefined}
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => update(line.id, { text: fromBaseQty(remainingQty(line), line.factor) })}
                    >
                      Todo
                    </Button>
                  </div>
                </Td>
                <Td>
                  <input
                    type="checkbox"
                    aria-label={`Regresa a inventario ${line.productName}`}
                    checked={row.restock}
                    onChange={(e) => update(line.id, { restock: e.target.checked })}
                    className="size-4"
                  />
                </Td>
                <Td className="text-right tabular-nums">{amount ? money(amount) : ''}</Td>
              </Tr>
            ))}
          </TBody>
        </Table>
        {invalid && <Alert tone="warning">Revisa las cantidades: no pueden superar lo que queda por devolver.</Alert>}
        <div className="grid grid-cols-[12rem_1fr] gap-3">
          <Field label="Se devuelve por">
            <Select value={method} onChange={(e) => setMethod(e.target.value as 'cash' | 'transfer')}>
              <option value="cash">Efectivo (sale de la caja)</option>
              <option value="transfer">Transferencia</option>
            </Select>
          </Field>
          <Field label="Motivo" error={reason && reason.trim().length < 3 ? 'Escribe al menos 3 caracteres' : undefined}>
            <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
          </Field>
        </div>
      </div>
      <AuthorizationDialog
        reason={action.authReason}
        busy={action.busy}
        error={action.authError}
        confirmLabel="Autorizar devolución"
        onClose={action.closeAuth}
        onSubmit={(c) => void action.execute(c)}
      />
    </Dialog>
  )
}

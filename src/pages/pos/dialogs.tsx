import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ListRestart } from 'lucide-react'
import { parseMoney } from '@shared/money'
import type { DiscountSpec } from '@shared/pricing'
import type { HeldSaleDto, ProductDto } from '@shared/types'
import { decimalsForFactor, fromBaseQty, toBaseQty } from '@shared/units'
import { MoneyInput } from '@/components/MoneyInput'
import { TicketPreview } from '@/components/TicketPreview'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Alert, EmptyRow, Field, Input, Select, Table, TBody, Td, Th, THead, Tr } from '@/components/ui/primitives'
import { api, call, errorMessage } from '@/lib/api'
import { formatDateTime, money, qty } from '@/lib/utils'

const unitLabel = (p: ProductDto) => (p.factor === 1 ? 'piezas' : p.baseUnit === 'g' ? 'kg' : 'litros')

/** Captura de cantidad en unidad comercial (RF-008: gramaje manual en v1). */
export function QuantityDialog({
  product,
  initial,
  onClose,
  onConfirm
}: {
  product: ProductDto | null
  initial: number | null
  onClose: () => void
  onConfirm: (qtyBase: number) => void
}) {
  const [text, setText] = useState('')
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (product) {
      setText(initial ? fromBaseQty(initial, product.factor) : product.factor === 1 ? '1' : '')
      window.setTimeout(() => ref.current?.select(), 50)
    }
  }, [product, initial])
  if (!product) return null
  const value = toBaseQty(text, product.factor)
  const decimals = decimalsForFactor(product.factor)
  const submit = (e?: FormEvent) => {
    e?.preventDefault()
    if (value !== null) onConfirm(value)
  }
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={product.name}
      description={`Cantidad en ${unitLabel(product)} · ${money(product.salePrice)} por ${product.factor === 1 ? 'pieza' : unitLabel(product)}`}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button onClick={() => submit()} disabled={value === null}>
            Aceptar
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-2">
        <Field
          label={`Cantidad (${unitLabel(product)})`}
          error={text && value === null ? `Usa un número mayor que cero con máximo ${decimals} decimales` : undefined}
          hint={product.factor !== 1 ? 'Ejemplo: 0.350 son 350 gramos' : undefined}
        >
          <Input ref={ref} value={text} onChange={(e) => setText(e.target.value)} inputMode="decimal" className="h-14 text-2xl font-semibold tabular-nums" />
        </Field>
        <p className="text-sm text-muted-foreground">Existencia: {qty(product.stock, product.factor, product.baseUnit)}</p>
      </form>
    </Dialog>
  )
}

/** Descuento por línea o por venta, en porcentaje o importe. */
export function DiscountDialog({
  open,
  title,
  current,
  onClose,
  onConfirm
}: {
  open: boolean
  title: string
  current: DiscountSpec | null
  onClose: () => void
  onConfirm: (spec: DiscountSpec | null) => void
}) {
  const [kind, setKind] = useState<DiscountSpec['kind']>('percent')
  const [text, setText] = useState('')
  useEffect(() => {
    if (open) {
      setKind(current?.kind ?? 'percent')
      setText(current ? (current.kind === 'percent' ? fromBaseQty(current.value, 100) : fromBaseQty(current.value, 100)) : '')
    }
  }, [open, current])
  const value = kind === 'percent' ? toBaseQty(text, 100) : parseMoney(text)
  const valid = value !== null && value > 0 && (kind === 'amount' || value <= 10000)
  const submit = (e?: FormEvent) => {
    e?.preventDefault()
    if (valid) onConfirm({ kind, value: value! })
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={title}
      description="Si supera el límite de tu rol, al cobrar se pedirá la autorización de un administrador."
      footer={
        <>
          {current && (
            <Button variant="ghost" className="mr-auto text-destructive" onClick={() => onConfirm(null)}>
              Quitar descuento
            </Button>
          )}
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button onClick={() => submit()} disabled={!valid}>
            Aplicar
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="grid grid-cols-[10rem_1fr] gap-3">
        <Field label="Tipo">
          <Select value={kind} onChange={(e) => setKind(e.target.value as DiscountSpec['kind'])}>
            <option value="percent">Porcentaje</option>
            <option value="amount">Importe</option>
          </Select>
        </Field>
        <Field label={kind === 'percent' ? 'Porcentaje' : 'Importe'} error={text && !valid ? 'Valor inválido' : undefined}>
          {kind === 'percent' ? (
            <Input autoFocus value={text} onChange={(e) => setText(e.target.value)} inputMode="decimal" placeholder="5" />
          ) : (
            <MoneyInput autoFocus value={text} onValueChange={setText} placeholder="0.00" />
          )}
        </Field>
      </form>
    </Dialog>
  )
}

/** RF-002: credenciales de quien tiene el permiso, en la misma pantalla. Queda en auditoría. */
export function AuthorizationDialog({
  reason,
  busy,
  error,
  confirmLabel = 'Autorizar y cobrar',
  onClose,
  onSubmit
}: {
  reason: string | null
  busy: boolean
  error: string | null
  confirmLabel?: string
  onClose: () => void
  onSubmit: (credentials: { username: string; password: string }) => void
}) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  useEffect(() => {
    if (reason !== null) {
      setUsername('')
      setPassword('')
    }
  }, [reason])
  const submit = (e?: FormEvent) => {
    e?.preventDefault()
    if (username && password) onSubmit({ username, password })
  }
  return (
    <Dialog
      open={reason !== null}
      onOpenChange={(o) => !o && onClose()}
      title="Autorización requerida"
      description={reason ?? undefined}
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancelar
          </Button>
          <Button onClick={() => submit()} disabled={busy || !username || !password}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-3">
        {error && <Alert>{error}</Alert>}
        <Field label="Usuario que autoriza">
          <Input autoFocus value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" />
        </Field>
        <Field label="Contraseña">
          <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" />
        </Field>
        <button type="submit" className="hidden" />
      </form>
    </Dialog>
  )
}

/** Ventas en espera de la sesión de caja: retomar o descartar. */
export function HeldSalesDialog({
  open,
  onClose,
  onResume
}: {
  open: boolean
  onClose: () => void
  onResume: (held: HeldSaleDto) => void
}) {
  const [items, setItems] = useState<HeldSaleDto[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = async () => {
    try {
      setItems(await call(api().sales.held()))
      setError(null)
    } catch (e) {
      setError(errorMessage(e))
    }
  }
  useEffect(() => {
    if (open) void load()
  }, [open])
  const discard = async (id: number) => {
    try {
      await call(api().sales.discardHeld({ saleId: id }))
      await load()
    } catch (e) {
      setError(errorMessage(e))
    }
  }
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()} title="Ventas en espera" className="max-w-2xl">
      {error && <Alert>{error}</Alert>}
      <Table>
        <THead>
          <Tr>
            <Th>Apartada</Th>
            <Th>Por</Th>
            <Th className="text-right">Artículos</Th>
            <Th className="text-right">Total</Th>
            <Th />
          </Tr>
        </THead>
        <TBody>
          {items === null && !error && (
            <tr>
              <td colSpan={5} className="py-8 text-center text-sm text-muted-foreground" role="status">
                Cargando…
              </td>
            </tr>
          )}
          {items?.length === 0 && (
            <EmptyRow colSpan={5} icon={ListRestart}>
              No hay ventas en espera.
            </EmptyRow>
          )}
          {items?.map((h) => (
            <Tr key={h.id}>
              <Td>{formatDateTime(h.createdAt)}</Td>
              <Td>{h.userName}</Td>
              <Td className="text-right">{h.itemCount}</Td>
              <Td className="text-right tabular-nums">{money(h.total)}</Td>
              <Td className="text-right">
                <div className="flex justify-end gap-1">
                  <Button size="sm" onClick={() => onResume(h)}>
                    Retomar
                  </Button>
                  <Button size="sm" variant="ghost-danger" onClick={() => void discard(h.id)}>
                    Descartar
                  </Button>
                </div>
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>
    </Dialog>
  )
}

/** Resultado del cobro: cambio grande, impresión del ticket y siguiente venta. */
export function SaleDoneDialog({
  result,
  onClose
}: {
  result: { saleId: number; folio: string; total: number; change: number; pending: boolean } | null
  onClose: () => void
}) {
  const [printing, setPrinting] = useState(false)
  const [preview, setPreview] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    setPreview(null)
    setError(null)
  }, [result])
  if (!result) return null
  const print = async () => {
    setPrinting(true)
    setError(null)
    try {
      await call(api().tickets.print({ saleId: result.saleId }))
      onClose()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setPrinting(false)
    }
  }
  const showPreview = async () => {
    try {
      setPreview((await call(api().tickets.preview({ saleId: result.saleId }))).html)
    } catch (e) {
      setError(errorMessage(e))
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Venta ${result.folio} registrada`}
      footer={
        <>
          <Button variant="ghost" className="mr-auto" onClick={() => void showPreview()}>
            Ver ticket
          </Button>
          <Button variant="outline" onClick={onClose}>
            Sin ticket (Esc)
          </Button>
          <Button autoFocus onClick={() => void print()} disabled={printing}>
            {printing ? 'Imprimiendo…' : 'Imprimir ticket (Enter)'}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="grid grid-cols-[2fr_3fr] gap-3 text-center">
          <div className="flex flex-col justify-center rounded-lg border bg-muted p-3">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Total cobrado</div>
            <div className="mt-0.5 text-2xl font-semibold tabular-nums">{money(result.total)}</div>
          </div>
          <div className="rounded-lg border border-success/30 bg-success-soft p-3" aria-live="polite">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-success-strong">Cambio a entregar</div>
            <div className="mt-0.5 text-5xl font-bold leading-tight tabular-nums text-success-strong">{money(result.change)}</div>
          </div>
        </div>
        {result.pending && <Alert tone="warning">La transferencia quedó pendiente de verificar.</Alert>}
        {error && <Alert>{error}</Alert>}
        {preview && <TicketPreview html={preview} />}
      </div>
    </Dialog>
  )
}

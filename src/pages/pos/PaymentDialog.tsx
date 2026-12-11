import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { centsToInput } from '@shared/money'
import { planPayments } from '@shared/pricing'
import type { PaymentsInput } from '@shared/schemas'
import { MoneyInput, moneyValue } from '@/components/MoneyInput'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Alert, Field, Input } from '@/components/ui/primitives'
import { cn, money } from '@/lib/utils'

interface TransferDraft {
  amount: string
  reference: string
  confirmNow: boolean
}

const BILLS = [5000, 10000, 20000, 50000, 100000]

/**
 * Cobro (RF-010): efectivo con cambio, transferencias (pendientes hasta verificarse) o combinado.
 * La suma debe igualar el total; el Main Process vuelve a validarlo al confirmar.
 */
export function PaymentDialog({
  open,
  title = 'Cobrar',
  total,
  canConfirmTransfers,
  busy,
  error,
  onClose,
  onSubmit
}: {
  open: boolean
  title?: string
  total: number
  canConfirmTransfers: boolean
  busy: boolean
  error: string | null
  onClose: () => void
  onSubmit: (payments: PaymentsInput) => void
}) {
  const [cash, setCash] = useState('')
  const [transfers, setTransfers] = useState<TransferDraft[]>([])
  const cashRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (open) {
      setCash('')
      setTransfers([])
      window.setTimeout(() => cashRef.current?.focus(), 50)
    }
  }, [open])

  const parsed = useMemo(() => {
    const amounts = transfers.map((t) => moneyValue(t.amount))
    if (amounts.some((a) => a === null)) return { error: 'Revisa el importe de cada transferencia', plan: null }
    if (transfers.some((t) => !t.reference.trim())) return { error: 'Escribe la referencia de cada transferencia', plan: null }
    const cashValue = cash.trim() === '' ? null : moneyValue(cash)
    if (cash.trim() !== '' && cashValue === null) return { error: 'Importe en efectivo inválido', plan: null }
    try {
      return { error: null, plan: planPayments(total, { cashReceived: cashValue, transfers: amounts as number[] }) }
    } catch (e) {
      return { error: e instanceof Error ? e.message : 'Pago inválido', plan: null }
    }
  }, [cash, transfers, total])

  const transferSum = transfers.reduce((s, t) => s + (moneyValue(t.amount) ?? 0), 0)
  const cashDue = Math.max(0, total - transferSum)

  const submit = (e?: FormEvent) => {
    e?.preventDefault()
    if (!parsed.plan || busy) return
    onSubmit({
      cashReceived: parsed.plan.cashAmount > 0 ? parsed.plan.cashReceived : null,
      transfers: transfers.map((t) => ({
        amount: moneyValue(t.amount)!,
        reference: t.reference.trim(),
        confirmNow: canConfirmTransfers && t.confirmNow
      }))
    })
  }

  const setTransfer = (i: number, patch: Partial<TransferDraft>) =>
    setTransfers((list) => list.map((t, j) => (j === i ? { ...t, ...patch } : t)))

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={title}
      className="max-w-xl"
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancelar (Esc)
          </Button>
          <Button onClick={() => submit()} disabled={!parsed.plan || busy}>
            {busy ? 'Registrando…' : 'Confirmar cobro (Enter)'}
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-4">
        <div className="rounded-lg bg-slate-900 px-4 py-3 text-center text-white">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-300">Total a cobrar</div>
          <div className="text-4xl font-bold tabular-nums">{money(total)}</div>
        </div>
        {error && <Alert>{error}</Alert>}

        <Field label={transfers.length ? `Efectivo recibido (por cobrar en efectivo: ${money(cashDue)})` : 'Efectivo recibido'}>
          <MoneyInput ref={cashRef} value={cash} onValueChange={setCash} placeholder="0.00" className="h-14 text-2xl font-semibold" />
        </Field>
        <div className="grid grid-cols-5 gap-2" role="group" aria-label="Importes rápidos en efectivo">
          <Button size="lg" variant="secondary" className="h-12 px-2 font-semibold" onClick={() => setCash(centsToInput(cashDue))} disabled={cashDue === 0}>
            Exacto
          </Button>
          {BILLS.filter((b) => b >= cashDue).slice(0, 4).map((b) => (
            <Button key={b} size="lg" variant="outline" className="h-12 px-2 font-semibold tabular-nums" onClick={() => setCash(centsToInput(b))}>
              {money(b)}
            </Button>
          ))}
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium">Transferencias</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setTransfers((l) => [...l, { amount: centsToInput(Math.max(0, total - transferSum)), reference: '', confirmNow: false }])}
              disabled={transfers.length >= 5 || transferSum >= total}
            >
              <Plus /> Agregar transferencia
            </Button>
          </div>
          {transfers.map((t, i) => (
            <div key={i} className="grid grid-cols-[9rem_1fr_auto] items-end gap-2 rounded-md border bg-muted/50 p-2.5">
              <Field label="Importe">
                <MoneyInput value={t.amount} onValueChange={(v) => setTransfer(i, { amount: v })} />
              </Field>
              <Field label="Referencia bancaria">
                <Input value={t.reference} onChange={(e) => setTransfer(i, { reference: e.target.value })} maxLength={60} />
              </Field>
              <Button size="icon" variant="ghost" onClick={() => setTransfers((l) => l.filter((_, j) => j !== i))} aria-label={`Quitar transferencia ${i + 1}`}>
                <Trash2 />
              </Button>
              {canConfirmTransfers && (
                <label className="col-span-3 flex items-center gap-2 text-xs text-muted-foreground">
                  <input type="checkbox" checked={t.confirmNow} onChange={(e) => setTransfer(i, { confirmNow: e.target.checked })} />
                  Ya verifiqué que llegó al banco (confirmar ahora)
                </label>
              )}
            </div>
          ))}
          {transfers.length > 0 && (
            <p className="text-xs text-muted-foreground">Las transferencias sin confirmar quedan pendientes y deben verificarse antes del corte de caja.</p>
          )}
        </div>

        <div
          className={cn(
            'flex items-center justify-between rounded-lg border px-4 py-3',
            parsed.plan && parsed.plan.change > 0 ? 'border-success/30 bg-success-soft text-success-strong' : 'bg-muted'
          )}
          aria-live="polite"
        >
          <span className="text-sm font-semibold uppercase tracking-wide">Cambio</span>
          <span className="text-3xl font-bold tabular-nums">{parsed.plan ? money(parsed.plan.change) : '—'}</span>
        </div>
        {parsed.error && (cash.trim() !== '' || transfers.length > 0) && <p className="text-sm font-medium text-destructive">{parsed.error}</p>}
        <button type="submit" className="hidden" />
      </form>
    </Dialog>
  )
}

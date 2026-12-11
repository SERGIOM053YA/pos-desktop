import { useState } from 'react'
import { toast } from 'sonner'
import { ArrowDownToLine, ArrowUpFromLine, Banknote, History, Landmark, Lock, ReceiptText } from 'lucide-react'
import type { CashSummaryDto } from '@shared/types'
import type { PageProps } from '@/app/Shell'
import { useRefreshCashStatus } from '@/app/cash-status'
import { useSession } from '@/app/session'
import { MoneyInput, moneyValue } from '@/components/MoneyInput'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Alert, Badge, Card, CardHeader, EmptyRow, Field, Input, Kpi, LoadingState, PageHeader, Table, TBody, Td, Textarea, Th, THead, Tr } from '@/components/ui/primitives'
import { api, call, errorMessage } from '@/lib/api'
import { useAction, useLoad } from '@/lib/hooks'
import { cn, formatDateTime, money } from '@/lib/utils'

/** Caja (RF-011): apertura, entradas y salidas, corte con conteo e historial de sesiones. */
export function CashPage({ navigate }: PageProps) {
  const { can } = useSession()
  const summary = useLoad(() => call(api().cash.summary()), [])
  const history = useLoad(() => (can('cash.open') || can('reports.global') ? call(api().cash.list({ limit: 30 })) : Promise.resolve([])), [])
  const [detail, setDetail] = useState<CashSummaryDto | null>(null)
  const refreshCashStatus = useRefreshCashStatus()

  const reload = () => {
    refreshCashStatus()
    void summary.reload()
    void history.reload()
  }

  // FE-005: un fallo al consultar el detalle se informa en lugar de perderse en silencio.
  const openDetail = async (id: number) => {
    try {
      const s = await call(api().cash.summary({ cashRegisterId: id }))
      setDetail(s)
    } catch (e) {
      toast.error(`No se pudo abrir el detalle de la caja: ${errorMessage(e)}`)
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Caja"
        description="Una sola caja abierta a la vez. El efectivo esperado se calcula con lo cobrado, no con lo recibido."
        actions={summary.data ? <Button variant="outline" onClick={() => navigate('pos')}>Ir al punto de venta</Button> : undefined}
      />
      {summary.error && <Alert>{summary.error}</Alert>}
      {summary.loading && !summary.data && !summary.error && <LoadingState label="Consultando la caja…" className="py-8" />}
      {!summary.loading && !summary.data && (can('cash.open') ? <OpenRegisterCard onOpened={reload} /> : <Alert tone="info">No hay caja abierta.</Alert>)}
      {summary.data && <OpenRegisterView summary={summary.data} onChange={reload} />}

      {(history.data?.length ?? 0) > 0 && (
        <Card>
          <CardHeader title={<span className="flex items-center gap-2"><History className="size-4 text-muted-foreground" aria-hidden /> Sesiones de caja</span>} description="Últimas 30 aperturas y cortes." />
          <Table>
            <THead>
              <Tr>
                <Th>Apertura</Th>
                <Th>Abrió</Th>
                <Th>Cierre</Th>
                <Th className="text-right">Ventas</Th>
                <Th className="text-right">Esperado</Th>
                <Th className="text-right">Contado</Th>
                <Th className="text-right">Diferencia</Th>
                <Th />
              </Tr>
            </THead>
            <TBody>
              {history.data!.map((r) => (
                <Tr key={r.id}>
                  <Td>{formatDateTime(r.openedAt)}</Td>
                  <Td>{r.openedByName}</Td>
                  <Td>{r.status === 'open' ? <Badge tone="success">Abierta</Badge> : `${formatDateTime(r.closedAt)} · ${r.closedByName ?? ''}`}</Td>
                  <Td className="text-right tabular-nums">{r.totalSales === null ? '—' : money(r.totalSales)}</Td>
                  <Td className="text-right tabular-nums">{r.expectedCash === null ? '—' : money(r.expectedCash)}</Td>
                  <Td className="text-right tabular-nums">{r.countedCash === null ? '—' : money(r.countedCash)}</Td>
                  <Td className={cn('text-right font-medium tabular-nums', r.difference ? 'text-destructive' : r.difference === 0 ? 'text-success' : '')}>{r.difference === null ? '—' : money(r.difference)}</Td>
                  <Td className="text-right">
                    <Button size="sm" variant="ghost" onClick={() => void openDetail(r.id)}>
                      Ver
                    </Button>
                  </Td>
                </Tr>
              ))}
            </TBody>
          </Table>
        </Card>
      )}
      <Dialog open={detail !== null} onOpenChange={(o) => !o && setDetail(null)} title="Detalle de la sesión de caja" className="max-w-3xl">
        {detail && <SummaryGrid summary={detail} />}
        {detail?.register.closingNotes && <p className="mt-3 text-sm">Observaciones: {detail.register.closingNotes}</p>}
        {detail && <MovementsTable summary={detail} />}
      </Dialog>
    </div>
  )
}

function OpenRegisterCard({ onOpened }: { onOpened: () => void }) {
  const [amount, setAmount] = useState('')
  const [notes, setNotes] = useState('')
  const { busy, message, fields, run } = useAction()
  const value = moneyValue(amount)
  const open = async () => {
    if (value === null) return
    const r = await run(() => call(api().cash.open({ openingAmount: value, notes: notes || null })), 'Caja abierta')
    if (r) onOpened()
  }
  return (
    <Card className="max-w-lg">
      <CardHeader title="Abrir caja" description="Registra el fondo inicial con el que empieza el turno." />
      <div className="space-y-3 p-5">
        {message && <Alert>{message}</Alert>}
        <Field label="Fondo inicial" error={fields.openingAmount}>
          <MoneyInput autoFocus value={amount} onValueChange={setAmount} placeholder="0.00" />
        </Field>
        <Field label="Observaciones (opcional)">
          <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} />
        </Field>
        <Button onClick={() => void open()} disabled={busy || value === null}>
          Abrir caja
        </Button>
      </div>
    </Card>
  )
}

function SummaryGrid({ summary }: { summary: CashSummaryDto }) {
  const r = summary.register
  const breakdown: Array<[string, number, 'add' | 'sub' | 'base']> = [
    ['Fondo inicial', r.openingAmount, 'base'],
    ['Efectivo cobrado', summary.cashSales, 'add'],
    ['Entradas', summary.movementsIn, 'add'],
    ['Salidas', summary.movementsOut, 'sub'],
    ['Devoluciones en efectivo', summary.cashRefunds, 'sub']
  ]
  const pending = summary.pendingTransfers
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-3 gap-3">
        <Kpi label="Efectivo esperado" value={money(summary.expectedCash)} accent="primary" size="lg" icon={Banknote} hint="Lo que debe haber en la caja" />
        <Kpi
          label="Ventas totales"
          value={money(summary.salesTotal)}
          accent="success"
          size="lg"
          icon={ReceiptText}
          hint={`${summary.salesCount} ${summary.salesCount === 1 ? 'venta' : 'ventas'}`}
        />
        <Kpi
          label="Transferencias pendientes"
          value={money(pending)}
          accent={pending > 0 ? 'warning' : 'neutral'}
          size="lg"
          icon={Landmark}
          hint={pending > 0 ? 'Verifícalas antes del corte' : 'Sin pendientes por verificar'}
        />
      </div>
      <div className="grid grid-cols-[3fr_2fr] gap-3">
        <div className="rounded-lg border bg-card">
          <div className="border-b px-4 py-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Cuadre de efectivo</div>
          <dl className="divide-y text-sm">
            {breakdown.map(([label, value, kind]) => (
              <div key={label} className="flex items-center justify-between px-4 py-1.5">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className={cn('tabular-nums', kind === 'sub' && value > 0 && 'text-destructive')}>
                  {kind === 'add' ? '+ ' : kind === 'sub' ? '− ' : ''}
                  {money(value)}
                </dd>
              </div>
            ))}
            <div className="flex items-center justify-between bg-primary-soft px-4 py-2 font-semibold">
              <dt>Efectivo esperado</dt>
              <dd className="tabular-nums text-primary">{money(summary.expectedCash)}</dd>
            </div>
          </dl>
        </div>
        <div className="rounded-lg border bg-card">
          <div className="border-b px-4 py-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Transferencias</div>
          <dl className="divide-y text-sm">
            <div className="flex items-center justify-between px-4 py-1.5">
              <dt className="text-muted-foreground">Confirmadas</dt>
              <dd className="tabular-nums">{money(summary.confirmedTransfers)}</dd>
            </div>
            <div className="flex items-center justify-between px-4 py-1.5">
              <dt className="text-muted-foreground">Pendientes</dt>
              <dd className={cn('tabular-nums', pending > 0 && 'font-semibold text-warning')}>{money(pending)}</dd>
            </div>
          </dl>
        </div>
      </div>
    </div>
  )
}

function MovementsTable({ summary }: { summary: CashSummaryDto }) {
  return (
    <div className="mt-3 overflow-hidden rounded-lg border">
    <Table>
      <THead>
        <Tr>
          <Th>Hora</Th>
          <Th>Tipo</Th>
          <Th>Motivo</Th>
          <Th>Usuario</Th>
          <Th className="text-right">Importe</Th>
        </Tr>
      </THead>
      <TBody>
        {summary.movements.length === 0 && (
          <EmptyRow colSpan={5} icon={ArrowDownToLine}>
            Sin entradas ni salidas de efectivo en este turno.
          </EmptyRow>
        )}
        {summary.movements.map((m) => (
          <Tr key={m.id}>
            <Td>{formatDateTime(m.createdAt)}</Td>
            <Td>{m.type === 'in' ? <Badge tone="success">Entrada</Badge> : <Badge tone="warning">Salida</Badge>}</Td>
            <Td>{m.reason}</Td>
            <Td>{m.userName}</Td>
            <Td className="text-right tabular-nums">{money(m.type === 'in' ? m.amount : -m.amount)}</Td>
          </Tr>
        ))}
      </TBody>
    </Table>
    </div>
  )
}

function OpenRegisterView({ summary, onChange }: { summary: CashSummaryDto; onChange: () => void }) {
  const { can } = useSession()
  const [movement, setMovement] = useState<'in' | 'out' | null>(null)
  const [closing, setClosing] = useState(false)
  const r = summary.register
  return (
    <>
      <Card>
        <CardHeader
          title={<span className="flex items-center gap-2">Caja abierta <Badge tone="success">#{r.id}</Badge></span>}
          description={`Abrió ${r.openedByName} el ${formatDateTime(r.openedAt)}${r.openingNotes ? ` · ${r.openingNotes}` : ''}`}
          actions={
            <>
              {can('cash.movements') && (
                <>
                  <Button variant="outline" onClick={() => setMovement('in')}>
                    <ArrowDownToLine /> Entrada
                  </Button>
                  <Button variant="outline" onClick={() => setMovement('out')}>
                    <ArrowUpFromLine /> Salida
                  </Button>
                </>
              )}
              {can('cash.open') && (
                <Button onClick={() => setClosing(true)}>
                  <Lock /> Corte de caja
                </Button>
              )}
            </>
          }
        />
        <div className="space-y-3 p-5">
          {summary.blockers.length > 0 && <Alert tone="warning">Antes del corte resuelve: {summary.blockers.join(', ')}.</Alert>}
          <SummaryGrid summary={summary} />
          <MovementsTable summary={summary} />
        </div>
      </Card>
      <MovementDialog type={movement} onClose={() => setMovement(null)} onDone={onChange} />
      <CloseDialog open={closing} summary={summary} onClose={() => setClosing(false)} onDone={onChange} />
    </>
  )
}

function MovementDialog({ type, onClose, onDone }: { type: 'in' | 'out' | null; onClose: () => void; onDone: () => void }) {
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const { busy, message, fields, run, reset } = useAction()
  const value = moneyValue(amount)
  const close = () => {
    setAmount('')
    setReason('')
    reset()
    onClose()
  }
  const save = async () => {
    if (!type || value === null) return
    const r = await run(() => call(api().cash.movement({ type, amount: value, reason })), type === 'in' ? 'Entrada registrada' : 'Salida registrada')
    if (r) {
      close()
      onDone()
    }
  }
  return (
    <Dialog
      open={type !== null}
      onOpenChange={(o) => !o && close()}
      title={type === 'in' ? 'Entrada de efectivo' : 'Salida de efectivo'}
      footer={
        <>
          <Button variant="outline" onClick={close}>
            Cancelar
          </Button>
          <Button onClick={() => void save()} disabled={busy || value === null || reason.trim().length < 3}>
            Registrar
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {message && <Alert>{message}</Alert>}
        <Field label="Importe" error={fields.amount}>
          <MoneyInput autoFocus value={amount} onValueChange={setAmount} />
        </Field>
        <Field label="Motivo" error={fields.reason}>
          <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="Ej. pago a proveedor de agua" />
        </Field>
      </div>
    </Dialog>
  )
}

function CloseDialog({ open, summary, onClose, onDone }: { open: boolean; summary: CashSummaryDto; onClose: () => void; onDone: () => void }) {
  const [counted, setCounted] = useState('')
  const [notes, setNotes] = useState('')
  const { busy, message, fields, run, reset } = useAction()
  const value = moneyValue(counted)
  const difference = value === null ? null : value - summary.expectedCash
  const close = () => {
    setCounted('')
    setNotes('')
    reset()
    onClose()
  }
  const save = async () => {
    if (value === null) return
    const r = await run(() => call(api().cash.close({ countedCash: value, notes: notes || null })), 'Caja cerrada')
    if (r) {
      close()
      onDone()
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && close()}
      title="Corte de caja"
      description="Cuenta el efectivo físico de la caja y escríbelo."
      footer={
        <>
          <Button variant="outline" onClick={close}>
            Cancelar
          </Button>
          <Button onClick={() => void save()} disabled={busy || value === null || summary.blockers.length > 0}>
            Cerrar caja
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {summary.blockers.length > 0 && <Alert tone="warning">No se puede cerrar: {summary.blockers.join(', ')}.</Alert>}
        {message && <Alert>{message}</Alert>}
        <div className="flex justify-between rounded-md bg-muted/60 px-3 py-2 text-sm">
          <span>Efectivo esperado</span>
          <span className="font-semibold tabular-nums">{money(summary.expectedCash)}</span>
        </div>
        <Field label="Efectivo contado" error={fields.countedCash}>
          <MoneyInput autoFocus value={counted} onValueChange={setCounted} />
        </Field>
        {difference !== null && (
          <div className={cn('flex justify-between rounded-md border px-3 py-2 text-sm', difference !== 0 && 'border-destructive/40 text-destructive')}>
            <span>{difference === 0 ? 'Cuadra' : difference > 0 ? 'Sobrante' : 'Faltante'}</span>
            <span className="font-semibold tabular-nums">{money(difference)}</span>
          </div>
        )}
        <Field label={difference ? 'Observaciones (obligatorias por la diferencia)' : 'Observaciones (opcional)'} error={fields.notes}>
          <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} />
        </Field>
      </div>
    </Dialog>
  )
}

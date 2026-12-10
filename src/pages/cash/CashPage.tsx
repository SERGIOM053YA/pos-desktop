import { useState } from 'react'
import { toast } from 'sonner'
import { ArrowDownToLine, ArrowUpFromLine, Lock } from 'lucide-react'
import type { CashSummaryDto } from '@shared/types'
import type { PageProps } from '@/app/Shell'
import { useSession } from '@/app/session'
import { MoneyInput, moneyValue } from '@/components/MoneyInput'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Alert, Badge, Card, CardHeader, EmptyRow, Field, Input, PageHeader, Table, TBody, Td, Textarea, Th, THead, Tr } from '@/components/ui/primitives'
import { api, call, errorMessage } from '@/lib/api'
import { useAction, useLoad } from '@/lib/hooks'
import { cn, formatDateTime, money } from '@/lib/utils'

/** Caja (RF-011): apertura, entradas y salidas, corte con conteo e historial de sesiones. */
export function CashPage({ navigate }: PageProps) {
  const { can } = useSession()
  const summary = useLoad(() => call(api().cash.summary()), [])
  const history = useLoad(() => (can('cash.open') || can('reports.global') ? call(api().cash.list({ limit: 30 })) : Promise.resolve([])), [])
  const [detail, setDetail] = useState<CashSummaryDto | null>(null)

  const reload = () => {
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
      {!summary.loading && !summary.data && (can('cash.open') ? <OpenRegisterCard onOpened={reload} /> : <Alert tone="info">No hay caja abierta.</Alert>)}
      {summary.data && <OpenRegisterView summary={summary.data} onChange={reload} />}

      {(history.data?.length ?? 0) > 0 && (
        <Card>
          <CardHeader title="Sesiones de caja" />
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
                  <Td className={cn('text-right tabular-nums', r.difference ? 'text-destructive' : '')}>{r.difference === null ? '—' : money(r.difference)}</Td>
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
  const items: Array<[string, number, string?]> = [
    ['Fondo inicial', r.openingAmount],
    ['Efectivo cobrado', summary.cashSales],
    ['Entradas', summary.movementsIn],
    ['Salidas', -summary.movementsOut],
    ['Devoluciones en efectivo', -summary.cashRefunds],
    ['Efectivo esperado', summary.expectedCash, 'font-semibold'],
    ['Transferencias confirmadas', summary.confirmedTransfers],
    ['Transferencias pendientes', summary.pendingTransfers],
    [`Ventas (${summary.salesCount})`, summary.salesTotal, 'font-semibold']
  ]
  return (
    <div className="grid grid-cols-3 gap-3">
      {items.map(([label, value, cls]) => (
        <div key={label} className="rounded-md border px-3 py-2">
          <div className="text-xs text-muted-foreground">{label}</div>
          <div className={cn('text-lg tabular-nums', cls)}>{money(value)}</div>
        </div>
      ))}
    </div>
  )
}

function MovementsTable({ summary }: { summary: CashSummaryDto }) {
  return (
    <Table className="mt-3">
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
        {summary.movements.length === 0 && <EmptyRow colSpan={5}>Sin entradas ni salidas de efectivo.</EmptyRow>}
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

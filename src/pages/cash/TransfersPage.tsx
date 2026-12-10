import { useState } from 'react'
import type { PaymentDto } from '@shared/types'
import type { PageProps } from '@/app/Shell'
import { useSession } from '@/app/session'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Alert, Card, EmptyRow, Field, Input, PageHeader, Table, TBody, Td, Th, THead, Tr } from '@/components/ui/primitives'
import { api, call } from '@/lib/api'
import { useAction, useLoad } from '@/lib/hooks'
import { formatDateTime, money } from '@/lib/utils'

/**
 * Transferencias por verificar (RF-010). Confirmar la pasa a cobrada; rechazarla deja la venta con saldo
 * por cobrar. Mientras haya pendientes no se puede hacer el corte de caja.
 */
export function TransfersPage(_props: PageProps) {
  const { can } = useSession()
  const list = useLoad(() => call(api().payments.pending()), [])
  const [rejecting, setRejecting] = useState<PaymentDto | null>(null)
  const [reason, setReason] = useState('')
  const { busy, message, fields, run } = useAction()

  const confirm = async (p: PaymentDto) => {
    const r = await run(() => call(api().payments.verify({ paymentId: p.id, decision: 'confirm' })), 'Transferencia confirmada')
    if (r) void list.reload()
  }

  const reject = async () => {
    if (!rejecting) return
    const r = await run(
      () => call(api().payments.verify({ paymentId: rejecting.id, decision: 'reject', reason })),
      'Transferencia rechazada: la venta quedó con saldo por cobrar'
    )
    if (r) {
      setRejecting(null)
      setReason('')
      void list.reload()
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader title="Transferencias por verificar" description="Revisa en la banca que cada transferencia haya llegado antes de confirmarla." />
      {list.error && <Alert>{list.error}</Alert>}
      {message && !rejecting && <Alert>{message}</Alert>}
      <Card>
        <Table>
          <THead>
            <Tr>
              <Th>Venta</Th>
              <Th>Referencia</Th>
              <Th>Fecha de la transferencia</Th>
              <Th>Registró</Th>
              <Th className="text-right">Importe</Th>
              <Th />
            </Tr>
          </THead>
          <TBody>
            {list.data?.length === 0 && <EmptyRow colSpan={6}>No hay transferencias pendientes.</EmptyRow>}
            {list.data?.map((p) => (
              <Tr key={p.id}>
                <Td className="font-medium">{p.saleFolio}</Td>
                <Td>{p.bankReference}</Td>
                <Td>{formatDateTime(p.transferAt)}</Td>
                <Td>{p.registeredByName}</Td>
                <Td className="text-right tabular-nums">{money(p.amount)}</Td>
                <Td className="text-right">
                  {can('payments.verify') && (
                    <div className="flex justify-end gap-1">
                      <Button size="sm" onClick={() => void confirm(p)} disabled={busy}>
                        Confirmar
                      </Button>
                      <Button size="sm" variant="ghost" className="text-destructive" onClick={() => setRejecting(p)} disabled={busy}>
                        Rechazar
                      </Button>
                    </div>
                  )}
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      </Card>
      <Dialog
        open={rejecting !== null}
        onOpenChange={(o) => !o && setRejecting(null)}
        title={`Rechazar transferencia de ${rejecting ? money(rejecting.amount) : ''}`}
        description="La venta quedará con saldo por cobrar en efectivo u otra transferencia."
        footer={
          <>
            <Button variant="outline" onClick={() => setRejecting(null)}>
              Cancelar
            </Button>
            <Button variant="destructive" onClick={() => void reject()} disabled={busy || reason.trim().length < 3}>
              Rechazar
            </Button>
          </>
        }
      >
        {message && <Alert>{message}</Alert>}
        <Field label="Motivo" error={fields.reason}>
          <Input autoFocus value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ej. no aparece en el estado de cuenta" />
        </Field>
      </Dialog>
    </div>
  )
}

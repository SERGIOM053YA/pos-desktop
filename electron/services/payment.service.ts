import { MoneyError } from '@shared/money'
import { planPayments } from '@shared/pricing'
import type { PaymentsParsed } from '@shared/schemas'
import { verifyTransferSchema } from '@shared/schemas'
import type { PaymentDto } from '@shared/types'
import type { AccessService, Actor } from './access.service'
import type { AuditService } from './audit.service'
import type { ServiceContext } from './context'
import { AppError, forbidden, notFound, validation } from './errors'

export interface RecordedPayments {
  paymentIds: number[]
  cashReceived: number | null
  change: number
  pendingTransfers: number
}

/**
 * Pagos (RF-010). Efectivo: recibido, cambio y cobrado (= recibido − cambio). Transferencia: referencia,
 * fecha, usuario y estado pendiente/confirmada/rechazada. Combinado: la suma iguala el importe (RN-021).
 */
export class PaymentService {
  constructor(
    private readonly ctx: ServiceContext,
    private readonly access: AccessService,
    private readonly audit: AuditService
  ) {}

  /**
   * Registra los pagos de `amountDue` para una venta. Debe llamarse dentro de la transacción de la venta.
   * Las transferencias quedan pendientes salvo que quien cobra tenga payments.verify y marque confirmNow.
   */
  record(saleId: number, amountDue: number, input: PaymentsParsed, actor: Actor, nowIso: string): RecordedPayments {
    let plan
    try {
      plan = planPayments(
        amountDue,
        { cashReceived: input.cashReceived, transfers: input.transfers.map((t) => t.amount) }
      )
    } catch (error) {
      if (error instanceof MoneyError) throw validation(error.message)
      throw error
    }
    const ids: number[] = []
    let pending = 0
    for (const transfer of input.transfers) {
      if (transfer.confirmNow && !actor.permissions.has('payments.verify')) {
        throw forbidden('Confirmar una transferencia requiere el permiso payments.verify')
      }
      const status = transfer.confirmNow ? 'confirmed' : 'pending'
      if (status === 'pending') pending++
      ids.push(
        this.ctx.repos.sales.insertPayment({
          saleId,
          method: 'transfer',
          amount: transfer.amount,
          receivedAmount: null,
          changeAmount: null,
          bankReference: transfer.reference,
          transferAt: transfer.transferAt ?? nowIso,
          status,
          registeredBy: actor.userId,
          verifiedBy: status === 'confirmed' ? actor.userId : null,
          verifiedAt: status === 'confirmed' ? nowIso : null,
          createdAt: nowIso
        })
      )
    }
    if (plan.cashAmount > 0) {
      ids.push(
        this.ctx.repos.sales.insertPayment({
          saleId,
          method: 'cash',
          amount: plan.cashAmount,
          receivedAmount: plan.cashReceived,
          changeAmount: plan.change,
          bankReference: null,
          transferAt: null,
          status: 'confirmed',
          registeredBy: actor.userId,
          verifiedBy: null,
          verifiedAt: null,
          createdAt: nowIso
        })
      )
    }
    return { paymentIds: ids, cashReceived: plan.cashReceived, change: plan.change, pendingTransfers: pending }
  }

  /** Transferencias por verificar (de cualquier sesión de caja). */
  pending(actorId: number): PaymentDto[] {
    this.access.requireAny(actorId, ['payments.verify', 'cash.open'])
    return this.ctx.repos.sales.pendingTransfers(null)
  }

  /**
   * Confirma o rechaza una transferencia pendiente. Al rechazarla, la venta queda con saldo por cobrar
   * y debe cobrarse por otro medio antes del cierre de caja (RF-010).
   */
  verify(actorId: number, input: unknown): PaymentDto {
    const data = verifyTransferSchema.parse(input)
    const actor = this.access.require(actorId, 'payments.verify')
    const now = this.ctx.clock.now().toISOString()
    return this.ctx.handle.transaction(() => {
      const payment = this.ctx.repos.sales.findPaymentRow(data.paymentId)
      if (!payment) throw notFound('El pago')
      if (payment.method !== 'transfer') throw new AppError('CONFLICT', 'Solo las transferencias se verifican')
      if (payment.status !== 'pending') throw new AppError('CONFLICT', 'La transferencia ya fue verificada')
      const status = data.decision === 'confirm' ? 'confirmed' : 'rejected'
      this.ctx.repos.sales.updatePayment(payment.id, { status, verifiedBy: actor.userId, verifiedAt: now })
      this.audit.log({
        userId: actor.userId,
        action: status === 'confirmed' ? 'payment.transfer_confirmed' : 'payment.transfer_rejected',
        module: 'sales',
        entity: 'payments',
        entityId: payment.id,
        oldData: { status: payment.status },
        newData: { status, saleId: payment.saleId, amount: payment.amount, reference: payment.bankReference },
        reason: data.reason
      })
      return this.ctx.repos.sales.payment(payment.id)!
    })
  }
}

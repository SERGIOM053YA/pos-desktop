import { formatMoney } from '@shared/money'
import type { PermissionKey } from '@shared/permissions'
import { refundAmount } from '@shared/refund'
import {
  cancelSaleSchema,
  refundSaleSchema,
  saleFolioSchema,
  salesQuerySchema,
  type AuthorizationInput
} from '@shared/schemas'
import type { RefundDto, RefundResult, SaleDto } from '@shared/types'
import type { SaleRow } from '../database/repositories/sale.repository'
import type { AccessService, Actor } from './access.service'
import type { AuditService } from './audit.service'
import type { AuthService } from './auth.service'
import { isExpired } from './batch-allocator'
import type { CashService } from './cash.service'
import type { ServiceContext } from './context'
import { AppError, forbidden, notFound, validation } from './errors'
import type { InventoryService } from './inventory.service'
import type { SalesService } from './sales.service'

/** Lote consumido por una línea de venta, en el orden de asignación. */
export interface ConsumedBatch {
  batchId: number
  qty: number
}

/** Porción de una devolución que corresponde a un lote. */
export interface ReturnPortion {
  batchId: number
  qty: number
}

/**
 * Reparte `qty` unidades devueltas entre los lotes que consumió la línea. Las devoluciones se toman del
 * último lote asignado hacia el primero (el último suele ser el de caducidad más lejana), saltando las
 * `alreadyReturned` unidades que ya se devolvieron antes. Así cada unidad vendida se devuelve una sola vez
 * y siempre a su lote de origen.
 */
export function planReturn(consumed: ConsumedBatch[], alreadyReturned: number, qty: number): ReturnPortion[] {
  const total = consumed.reduce((s, c) => s + c.qty, 0)
  if (qty <= 0 || alreadyReturned < 0 || alreadyReturned + qty > total) {
    throw new AppError('CONFLICT', 'La cantidad a devolver supera lo vendido')
  }
  let skip = alreadyReturned
  let pending = qty
  const out: ReturnPortion[] = []
  for (const c of [...consumed].reverse()) {
    if (pending === 0) break
    const free = c.qty - Math.min(skip, c.qty)
    skip = Math.max(0, skip - c.qty)
    const take = Math.min(free, pending)
    if (take > 0) {
      out.push({ batchId: c.batchId, qty: take })
      pending -= take
    }
  }
  return out
}

export { refundAmount }

interface StockOutcome {
  restocked: number
  wasted: number
}

/**
 * Cancelaciones y devoluciones (RF-015). Ninguna venta se borra: cambia de estado (RN-011).
 * - Cancelación: venta completa, misma sesión de caja (RN-026), con `sales.cancel` y motivo.
 * - Devolución: total o parcial, en cualquier sesión abierta, con `sales.refund` y motivo.
 * Sin el permiso, quien lo tenga autoriza con sus credenciales en la misma pantalla (RF-002).
 */
export class RefundService {
  constructor(
    private readonly ctx: ServiceContext,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly auth: AuthService,
    private readonly cash: CashService,
    private readonly inventory: InventoryService,
    private readonly sales: SalesService
  ) {}

  // ---------------------------------------------------------------------------
  // Consulta

  /** Busca una venta por folio para cancelarla o devolverla. */
  findByFolio(actorId: number, input: unknown): SaleDto {
    const { folio } = saleFolioSchema.parse(input)
    const actor = this.access.requireAny(actorId, ['sales.create', 'reports.global', 'reports.own'])
    const normalized = folio.toUpperCase()
    const id =
      this.ctx.repos.sales.findIdByFolio(normalized) ??
      (/^\d+$/.test(normalized) ? this.ctx.repos.sales.findIdByFolio(`V-${normalized.padStart(6, '0')}`) : undefined)
    if (id === undefined) throw notFound(`La venta ${folio}`)
    const sale = this.sales.saleDto(id)
    const visible =
      sale.userId === actor.userId ||
      actor.permissions.has('reports.global') ||
      actor.permissions.has('sales.refund') ||
      actor.permissions.has('sales.cancel')
    if (!visible) throw forbidden('Solo puedes consultar tus ventas')
    return sale
  }

  /** Devoluciones de una sesión de caja (por defecto la abierta). Sin reports.global, solo las propias. */
  list(actorId: number, input: unknown): RefundDto[] {
    const data = salesQuerySchema.parse(input ?? {})
    const actor = this.access.requireAny(actorId, ['sales.create', 'reports.global', 'reports.own'])
    const registerId = data.cashRegisterId ?? this.ctx.repos.cash.findOpenRow()?.id
    if (registerId === undefined) return []
    return this.ctx.repos.refunds.listByRegister(registerId, actor.permissions.has('reports.global') ? null : actor.userId)
  }

  // ---------------------------------------------------------------------------
  // Autorización

  /**
   * Devuelve el id de quien autoriza, o null si el propio usuario tiene el permiso.
   * Verificar la contraseña es costoso (Argon2id): se hace fuera de la transacción.
   */
  private async authorize(actor: Actor, permission: PermissionKey, credentials: AuthorizationInput | null, what: string) {
    if (actor.permissions.has(permission)) return null
    if (!credentials) {
      throw new AppError('AUTHORIZATION_REQUIRED', `Se requiere autorización de un administrador para ${what}`, {
        permissions: permission
      })
    }
    const authorizerId = await this.auth.verifyAuthorization(credentials.username, credentials.password, permission)
    if (authorizerId === actor.userId) throw forbidden('No puedes autorizarte a ti mismo')
    return authorizerId
  }

  /** Revisa al confirmar que el autorizador sigue activo y con el permiso. */
  private recheckAuthorizer(authorizerId: number | null, permission: PermissionKey): void {
    if (authorizerId === null) return
    if (!this.access.actor(authorizerId).permissions.has(permission)) {
      throw forbidden('El usuario que autoriza ya no tiene el permiso requerido')
    }
  }

  private saleRowOrThrow(saleId: number): SaleRow {
    const sale = this.ctx.repos.sales.findSaleRow(saleId)
    if (!sale || sale.status === 'held') throw notFound('La venta')
    return sale
  }

  // ---------------------------------------------------------------------------
  // Inventario

  /**
   * Reingresa `portions` a sus lotes de origen. Si `restock` es falso, o el lote ya caducó, se dio de baja
   * o no admite más (lo recibido), esa parte se registra como merma: entra y sale en el kárdex sin cambiar
   * la existencia, para que la trazabilidad cuadre (RN-019).
   */
  private returnToBatches(
    productId: number,
    portions: ReturnPortion[],
    restock: boolean,
    type: 'cancel' | 'refund',
    ref: { table: string; id: number },
    wasteReason: string,
    actorId: number,
    nowIso: string,
    today: string
  ): StockOutcome {
    const outcome: StockOutcome = { restocked: 0, wasted: 0 }
    for (const portion of portions) {
      const batch = this.ctx.repos.inventory.findBatch(portion.batchId)!
      const usable = restock && batch.status !== 'written_off' && !isExpired(batch.expiresAt, today)
      const fits = usable ? Math.min(portion.qty, batch.qtyReceived - batch.qtyAvailable) : 0
      const waste = portion.qty - fits
      const movement = { productId, batchId: batch.id, refTable: ref.table, refId: ref.id, userId: actorId, createdAt: nowIso }
      if (fits > 0) {
        this.ctx.repos.inventory.updateBatch(batch.id, { qtyAvailable: batch.qtyAvailable + fits, status: 'active' })
        this.ctx.repos.inventory.insertMovement({ ...movement, type, qtyDelta: fits, reason: null })
        outcome.restocked += fits
      }
      if (waste > 0) {
        this.ctx.repos.inventory.insertMovement({ ...movement, type, qtyDelta: waste, reason: null })
        this.ctx.repos.inventory.insertMovement({ ...movement, type: 'waste', qtyDelta: -waste, reason: wasteReason })
        outcome.wasted += waste
      }
    }
    return outcome
  }

  // ---------------------------------------------------------------------------
  // Cancelación

  async cancel(actorId: number, input: unknown): Promise<SaleDto> {
    const data = cancelSaleSchema.parse(input)
    const actor = this.access.requireAny(actorId, ['sales.create', 'sales.cancel'])
    this.assertCancellable(this.saleRowOrThrow(data.saleId), this.cash.openRegisterOrThrow().id)
    const authorizerId = await this.authorize(actor, 'sales.cancel', data.authorization, 'cancelar la venta')

    const now = this.ctx.clock.now().toISOString()
    const today = this.inventory.today()
    this.ctx.handle.transaction(() => {
      this.recheckAuthorizer(authorizerId, 'sales.cancel')
      const register = this.cash.openRegisterOrThrow()
      const sale = this.saleRowOrThrow(data.saleId)
      this.assertCancellable(sale, register.id)

      const payments = this.ctx.repos.sales.paymentRows(sale.id)
      const cashBack = payments.filter((p) => p.method === 'cash' && p.status === 'confirmed').reduce((s, p) => s + p.amount, 0)
      const transferBack = payments.filter((p) => p.method === 'transfer' && p.status === 'confirmed').reduce((s, p) => s + p.amount, 0)
      const expected = this.cash.expectedCash(register)
      if (cashBack > expected) {
        throw new AppError(
          'CONFLICT',
          `No hay suficiente efectivo en caja para devolver ${formatMoney(cashBack)} (hay ${formatMoney(expected)})`
        )
      }

      let wasted = 0
      for (const detail of this.ctx.repos.sales.detailRows(sale.id)) {
        const consumed = this.ctx.repos.sales.detailBatches(detail.id)
        const portions = planReturn(consumed, 0, detail.qty)
        wasted += this.returnToBatches(
          detail.productId,
          portions,
          true,
          'cancel',
          { table: 'sales', id: sale.id },
          `Cancelación ${sale.folio}: lote caducado o dado de baja`,
          actor.userId,
          now,
          today
        ).wasted
      }

      // Las transferencias pendientes ya no se esperan: quedan rechazadas.
      const rejected: number[] = []
      for (const p of payments) {
        if (p.status === 'pending') {
          this.ctx.repos.sales.updatePayment(p.id, { status: 'rejected', verifiedBy: actor.userId, verifiedAt: now })
          rejected.push(p.id)
        }
      }

      this.ctx.repos.sales.updateSale(sale.id, {
        status: 'cancelled',
        cancelledAt: now,
        cancelledBy: actor.userId,
        cancelReason: data.reason
      })
      this.audit.log({
        userId: actor.userId,
        authorizedBy: authorizerId,
        action: 'sale.cancelled',
        module: 'sales',
        entity: 'sales',
        entityId: sale.id,
        oldData: { status: sale.status, total: sale.total },
        newData: {
          folio: sale.folio,
          status: 'cancelled',
          cashReturned: cashBack,
          transfersToReturn: transferBack,
          pendingTransfersRejected: rejected,
          wastedQty: wasted
        },
        reason: data.reason
      })
    })
    return this.sales.saleDto(data.saleId)
  }

  private assertCancellable(sale: SaleRow, registerId: number): void {
    if (sale.status === 'cancelled') throw new AppError('CONFLICT', 'La venta ya está cancelada')
    if (sale.status !== 'completed') {
      throw new AppError('CONFLICT', 'La venta tiene devoluciones: registra una devolución por lo restante')
    }
    if (sale.cashRegisterId !== registerId) {
      throw new AppError('CONFLICT', 'Solo se cancela en la misma sesión de caja. Para esta venta registra una devolución.')
    }
  }

  // ---------------------------------------------------------------------------
  // Devolución

  async refund(actorId: number, input: unknown): Promise<RefundResult> {
    const data = refundSaleSchema.parse(input)
    const actor = this.access.requireAny(actorId, ['sales.create', 'sales.refund'])
    this.cash.openRegisterOrThrow()
    this.assertRefundable(data.saleId)
    const authorizerId = await this.authorize(actor, 'sales.refund', data.authorization, 'registrar la devolución')

    const now = this.ctx.clock.now().toISOString()
    const today = this.inventory.today()
    const refundId = this.ctx.handle.transaction(() => {
      this.recheckAuthorizer(authorizerId, 'sales.refund')
      const register = this.cash.openRegisterOrThrow()
      const sale = this.assertRefundable(data.saleId)
      const details = new Map(this.ctx.repos.sales.detailRows(sale.id).map((d) => [d.id, d]))

      const planned = data.lines.map((line) => {
        const detail = details.get(line.saleDetailId)
        if (!detail) throw validation('Un producto de la devolución no pertenece a la venta')
        const available = detail.qty - detail.qtyRefunded
        if (line.qty > available) {
          throw new AppError('CONFLICT', `«${detail.productName}»: solo quedan ${available} por devolver`)
        }
        const already = this.ctx.repos.refunds.refundedAmountOfDetail(detail.id)
        const amount = refundAmount(detail.lineTotal, detail.qty, detail.qtyRefunded, already, line.qty)
        return { line, detail, amount }
      })
      const total = planned.reduce((s, p) => s + p.amount, 0)
      if (total <= 0) throw validation('Los productos elegidos no tienen importe a devolver')

      const collected = this.ctx.repos.sales.paymentRows(sale.id).filter((p) => p.status === 'confirmed').reduce((s, p) => s + p.amount, 0)
      const refunded = this.ctx.repos.refunds.refundedTotal(sale.id)
      if (refunded + total > collected) {
        throw new AppError('CONFLICT', `La devolución supera lo cobrado (queda ${formatMoney(collected - refunded)})`)
      }
      if (data.method === 'cash') {
        const expected = this.cash.expectedCash(register)
        if (total > expected) {
          throw new AppError('CONFLICT', `No hay suficiente efectivo en caja (${formatMoney(expected)}). Devuelve por transferencia.`)
        }
      }

      const id = this.ctx.repos.refunds.insert({
        saleId: sale.id,
        cashRegisterId: register.id,
        method: data.method,
        total,
        reason: data.reason,
        userId: actor.userId,
        authorizedBy: authorizerId,
        createdAt: now
      })
      const items: Array<{ saleDetailId: number; qty: number; amount: number; restocked: number; wasted: number }> = []
      for (const { line, detail, amount } of planned) {
        const portions = planReturn(this.ctx.repos.sales.detailBatches(detail.id), detail.qtyRefunded, line.qty)
        const outcome = this.returnToBatches(
          detail.productId,
          portions,
          line.restock,
          'refund',
          { table: 'refunds', id },
          `Devolución de ${sale.folio}: ${line.restock ? 'lote caducado o dado de baja' : 'producto no está en condiciones'}`,
          actor.userId,
          now,
          today
        )
        // Si parte no pudo regresar al lote, la partida se divide en reingreso y merma.
        const restockedAmount = outcome.wasted === 0 ? amount : Math.round((amount * outcome.restocked) / line.qty)
        if (outcome.restocked > 0) {
          this.ctx.repos.refunds.insertItem({ refundId: id, saleDetailId: detail.id, qty: outcome.restocked, amount: restockedAmount, restock: true })
        }
        if (outcome.wasted > 0) {
          this.ctx.repos.refunds.insertItem({
            refundId: id,
            saleDetailId: detail.id,
            qty: outcome.wasted,
            amount: amount - (outcome.restocked > 0 ? restockedAmount : 0),
            restock: false
          })
        }
        this.ctx.repos.sales.updateDetail(detail.id, { qtyRefunded: detail.qtyRefunded + line.qty })
        detail.qtyRefunded += line.qty
        items.push({ saleDetailId: detail.id, qty: line.qty, amount, restocked: outcome.restocked, wasted: outcome.wasted })
      }

      const fully = [...details.values()].every((d) => d.qtyRefunded === d.qty)
      const status = fully ? 'refunded' : 'partially_refunded'
      this.ctx.repos.sales.updateSale(sale.id, { status })
      this.audit.log({
        userId: actor.userId,
        authorizedBy: authorizerId,
        action: 'sale.refunded',
        module: 'sales',
        entity: 'refunds',
        entityId: id,
        oldData: { saleStatus: sale.status, refundedBefore: refunded },
        newData: { saleId: sale.id, folio: sale.folio, saleStatus: status, method: data.method, total, cashRegisterId: register.id, items },
        reason: data.reason
      })
      return id
    })
    return { refund: this.ctx.repos.refunds.dto(refundId)!, sale: this.sales.saleDto(data.saleId) }
  }

  private assertRefundable(saleId: number): SaleRow {
    const sale = this.saleRowOrThrow(saleId)
    if (sale.status === 'cancelled') throw new AppError('CONFLICT', 'La venta está cancelada')
    if (sale.status === 'refunded') throw new AppError('CONFLICT', 'La venta ya se devolvió por completo')
    const summary = this.ctx.repos.sales.summary(saleId)!
    if (summary.hasPendingTransfer) {
      throw new AppError('CONFLICT', 'La venta tiene una transferencia sin verificar: verifícala antes de devolver')
    }
    if (summary.balanceDue > 0) {
      throw new AppError('CONFLICT', 'La venta tiene saldo por cobrar: cóbralo o cancela la venta antes de devolver')
    }
    return sale
  }
}

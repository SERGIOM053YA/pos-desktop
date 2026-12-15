import { canSeeStockAlerts, type PermissionKey } from '@shared/permissions'
import { formatMoney, lineAmount } from '@shared/money'
import {
  collectBalanceSchema,
  completeSaleSchema,
  discardHeldSchema,
  holdSaleSchema,
  saleIdSchema,
  salesQuerySchema,
  type AuthorizationInput
} from '@shared/schemas'
import type { CompleteSaleResult, HeldSaleDto, LowStockDto, SaleDto, SaleSummaryDto } from '@shared/types'
import type { AccessService, Actor } from './access.service'
import type { AuditService } from './audit.service'
import type { AuthService } from './auth.service'
import { allocateBatches } from './batch-allocator'
import type { CashService } from './cash.service'
import type { ServiceContext } from './context'
import { AppError, forbidden, notFound } from './errors'
import type { InventoryService } from './inventory.service'
import type { PaymentService } from './payment.service'
import type { PricedSale, PricingService, SaleAuthorization } from './pricing.service'

const AUTH_LABEL: Record<SaleAuthorization, string> = {
  'sales.wholesale': 'precio de mayoreo',
  'sales.discount_override': 'descuento mayor al límite'
}

/**
 * Punto de venta (RF-009). La confirmación es una sola transacción: venta, líneas, consumo de lotes
 * FEFO/FIFO, movimientos de inventario, pagos, folio consecutivo y auditoría (RN-005, RN-025).
 * Si algo falla, no queda nada registrado (RNF-003).
 */
/**
 * INT-S3-001: quién puede ver el detalle y el ticket de una venta ya registrada. Además del vendedor y de
 * reports.global, quien puede cancelar o devolver necesita consultar ventas ajenas (mismo criterio que
 * la búsqueda por folio). La lista de ventas de la caja sigue limitada por reports.global.
 */
/** Permisos con los que se puede abrir una venta (y su ticket); después se aplica canSeeSale. */
export const SALE_VIEW_PERMISSIONS: PermissionKey[] = ['sales.create', 'reports.global', 'reports.own', 'sales.refund', 'sales.cancel']

export function canSeeSale(actor: Actor, sale: { userId: number; status: string }): boolean {
  if (sale.userId === actor.userId || actor.permissions.has('reports.global')) return true
  // Una venta en espera ajena no se cancela ni se devuelve: no hay motivo para abrirla.
  if (sale.status === 'held') return false
  return actor.permissions.has('sales.refund') || actor.permissions.has('sales.cancel')
}

export class SalesService {
  constructor(
    private readonly ctx: ServiceContext,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly auth: AuthService,
    private readonly pricing: PricingService,
    private readonly payments: PaymentService,
    private readonly cash: CashService,
    private readonly inventory: InventoryService
  ) {}

  // ---------------------------------------------------------------------------
  // Consulta

  private canSeeAll(actor: Actor): boolean {
    return actor.permissions.has('reports.global')
  }

  private assertCanSee(actor: Actor, sale: { userId: number; status: string }): void {
    if (!canSeeSale(actor, sale)) throw forbidden('Solo puedes consultar tus ventas')
  }

  /** Venta completa con líneas y pagos, sin verificar permisos (uso interno). */
  saleDto(saleId: number): SaleDto {
    const summary = this.ctx.repos.sales.summary(saleId)
    if (!summary) throw notFound('La venta')
    return {
      ...summary,
      authorizedByName: this.ctx.repos.sales.authorizedByName(saleId),
      lines: this.ctx.repos.sales.lines(saleId),
      payments: this.ctx.repos.sales.payments(saleId),
      ...this.ctx.repos.sales.cancellation(saleId),
      refundedTotal: this.ctx.repos.refunds.refundedTotal(saleId),
      refunds: this.ctx.repos.refunds.listBySale(saleId)
    }
  }

  get(actorId: number, input: unknown): SaleDto {
    const { saleId } = saleIdSchema.parse(input)
    const actor = this.access.requireAny(actorId, SALE_VIEW_PERMISSIONS)
    const sale = this.saleDto(saleId)
    this.assertCanSee(actor, sale)
    return sale
  }

  /** Ventas de una sesión de caja (por defecto la abierta). Sin reports.global, solo las propias. */
  list(actorId: number, input: unknown): SaleSummaryDto[] {
    const data = salesQuerySchema.parse(input ?? {})
    const actor = this.access.requireAny(actorId, ['sales.create', 'reports.global', 'reports.own'])
    const registerId = data.cashRegisterId ?? this.ctx.repos.cash.findOpenRow()?.id
    if (registerId === undefined) return []
    return this.ctx.repos.sales.listByRegister(
      registerId,
      this.canSeeAll(actor) ? null : actor.userId,
      data.limit,
      data.offset
    )
  }

  listHeld(actorId: number): HeldSaleDto[] {
    this.access.require(actorId, 'sales.create')
    const open = this.ctx.repos.cash.findOpenRow()
    return open ? this.ctx.repos.sales.listHeld(open.id) : []
  }

  // ---------------------------------------------------------------------------
  // Ventas en espera

  /** Aparta un carrito en la sesión de caja abierta. Si viene heldSaleId, reemplaza ese borrador. */
  hold(actorId: number, input: unknown): HeldSaleDto {
    const data = holdSaleSchema.parse(input)
    const actor = this.access.require(actorId, 'sales.create')
    const now = this.ctx.clock.now().toISOString()
    const id = this.ctx.handle.transaction(() => {
      const register = this.cash.openRegisterOrThrow()
      const priced = this.pricing.price(data.lines, data.saleDiscount)
      const values = {
        subtotal: priced.cart.subtotal,
        discountTotal: priced.cart.discountTotal,
        total: priced.cart.total
      }
      let saleId: number
      if (data.heldSaleId !== null) {
        const held = this.heldRowInRegister(data.heldSaleId, register.id)
        saleId = held.id
        this.ctx.repos.sales.deleteHeldDetails(saleId)
        this.ctx.repos.sales.updateSale(saleId, values)
      } else {
        saleId = this.ctx.repos.sales.insertSale({
          folio: null,
          cashRegisterId: register.id,
          userId: actor.userId,
          status: 'held',
          ...values,
          createdAt: now
        })
      }
      this.insertDetails(saleId, priced, false)
      this.audit.log({
        userId: actor.userId,
        action: 'sale.held',
        module: 'sales',
        entity: 'sales',
        entityId: saleId,
        newData: { total: priced.cart.total, items: data.lines.length }
      })
      return saleId
    })
    return this.ctx.repos.sales.listHeld(this.ctx.repos.sales.findSaleRow(id)!.cashRegisterId).find((h) => h.id === id)!
  }

  /** Descarta un carrito apartado. Es un borrador: no afecta inventario ni caja. */
  discardHeld(actorId: number, input: unknown): void {
    const data = discardHeldSchema.parse(input)
    const actor = this.access.require(actorId, 'sales.create')
    this.ctx.handle.transaction(() => {
      const register = this.cash.openRegisterOrThrow()
      const held = this.heldRowInRegister(data.saleId, register.id)
      this.ctx.repos.sales.deleteHeldSale(held.id)
      this.audit.log({
        userId: actor.userId,
        action: 'sale.held_discarded',
        module: 'sales',
        entity: 'sales',
        entityId: held.id,
        oldData: { total: held.total, userId: held.userId },
        reason: data.reason ?? null
      })
    })
  }

  private heldRowInRegister(saleId: number, registerId: number) {
    const held = this.ctx.repos.sales.findSaleRow(saleId)
    if (!held || held.status !== 'held') throw notFound('La venta en espera')
    if (held.cashRegisterId !== registerId) {
      throw new AppError('CONFLICT', 'La venta en espera pertenece a otra sesión de caja')
    }
    return held
  }

  // ---------------------------------------------------------------------------
  // Confirmación

  /**
   * Verifica la autorización de quien tiene el permiso (RF-002): sus credenciales en la misma pantalla.
   * Devuelve el id del autorizador o null si no hacía falta.
   */
  private async authorize(actor: Actor, needs: SaleAuthorization[], credentials: AuthorizationInput | null): Promise<number | null> {
    if (needs.length === 0) return null
    if (!credentials) {
      throw new AppError(
        'AUTHORIZATION_REQUIRED',
        `Se requiere autorización de un administrador: ${needs.map((n) => AUTH_LABEL[n]).join(' y ')}`,
        { permissions: needs.join(',') }
      )
    }
    const [first, ...rest] = needs
    const authorizerId = await this.auth.verifyAuthorization(credentials.username, credentials.password, first!)
    if (authorizerId === actor.userId) throw forbidden('No puedes autorizar tu propia venta')
    const authorizer = this.access.actor(authorizerId)
    for (const permission of rest) {
      if (!authorizer.permissions.has(permission)) throw forbidden('El usuario que autoriza no tiene el permiso requerido')
    }
    return authorizerId
  }

  async complete(actorId: number, input: unknown): Promise<CompleteSaleResult> {
    const data = completeSaleSchema.parse(input)
    const actor = this.access.require(actorId, 'sales.create')
    // Fuera de la transacción: verificar la contraseña del autorizador es costoso (Argon2id).
    this.cash.openRegisterOrThrow()
    const preview = this.pricing.price(data.lines, data.saleDiscount)
    const needs = this.pricing.requiredAuthorizations(actor, preview)
    const authorizerId = await this.authorize(actor, needs, data.authorization)

    const now = this.ctx.clock.now().toISOString()
    const today = this.inventory.today()
    const outcome = this.ctx.handle.transaction(() => {
      const register = this.cash.openRegisterOrThrow()
      // Se recalcula dentro de la transacción con los precios vigentes.
      const priced = this.pricing.price(data.lines, data.saleDiscount)
      const needsNow = this.pricing.requiredAuthorizations(actor, priced)
      if (needsNow.some((n) => !needs.includes(n))) {
        throw new AppError('AUTHORIZATION_REQUIRED', 'Los precios cambiaron: se requiere autorización', {
          permissions: needsNow.join(',')
        })
      }
      const totals = {
        subtotal: priced.cart.subtotal,
        discountTotal: priced.cart.discountTotal,
        total: priced.cart.total
      }
      const folio = `V-${String(this.ctx.repos.sequences.next('sale')).padStart(6, '0')}`
      let saleId: number
      if (data.heldSaleId !== null) {
        saleId = this.heldRowInRegister(data.heldSaleId, register.id).id
        this.ctx.repos.sales.deleteHeldDetails(saleId)
        this.ctx.repos.sales.updateSale(saleId, {
          ...totals,
          folio,
          status: 'completed',
          userId: actor.userId,
          authorizedBy: authorizerId,
          completedAt: now
        })
      } else {
        saleId = this.ctx.repos.sales.insertSale({
          folio,
          cashRegisterId: register.id,
          userId: actor.userId,
          status: 'completed',
          ...totals,
          authorizedBy: authorizerId,
          createdAt: now,
          completedAt: now
        })
      }
      this.insertDetails(saleId, priced, true, { actorId: actor.userId, nowIso: now, today })
      const paid = this.payments.record(saleId, priced.cart.total, data.payments, actor, now)
      this.audit.log({
        userId: actor.userId,
        authorizedBy: authorizerId,
        action: 'sale.completed',
        module: 'sales',
        entity: 'sales',
        entityId: saleId,
        newData: {
          folio,
          ...totals,
          authorizations: needs,
          lines: priced.lines.map((l, i) => ({
            productId: l.product.id,
            qty: l.input.qty,
            unitPrice: l.unitPrice,
            priceType: l.input.priceType,
            discount: priced.cart.lines[i]!.discountAmount,
            lineTotal: priced.cart.lines[i]!.lineTotal
          })),
          payments: paid.paymentIds,
          change: paid.change
        }
      })
      return { saleId, change: paid.change }
    })
    // Bloque 4A: aviso no bloqueante si algún producto vendido quedó en su mínimo. Solo a quien puede ver existencias.
    const canSeeStock = canSeeStockAlerts((p) => actor.permissions.has(p))
    // La venta ya quedó confirmada: un fallo al calcular el aviso no puede convertirla en un error (cobro doble).
    let lowStock: LowStockDto[] = []
    if (canSeeStock) {
      try {
        lowStock = this.inventory.lowStockAmong(data.lines.map((l) => l.productId))
      } catch {
        lowStock = []
      }
    }
    return { sale: this.saleDto(outcome.saleId), change: outcome.change, lowStock }
  }

  /**
   * Inserta líneas. Si `consume`, reparte cada línea entre lotes (FEFO/FIFO, sin caducados), descuenta
   * existencia, registra el costo real por lote (RN-009) y un movimiento por lote.
   */
  private insertDetails(
    saleId: number,
    priced: PricedSale,
    consume: boolean,
    opts?: { actorId: number; nowIso: string; today: string }
  ): void {
    priced.lines.forEach((line, index) => {
      const amounts = priced.cart.lines[index]!
      const detailId = this.ctx.repos.sales.insertDetail({
        saleId,
        productId: line.product.id,
        productName: line.product.name,
        unitFactor: line.product.factor,
        qty: line.input.qty,
        unitPrice: line.unitPrice,
        priceType: line.input.priceType,
        // En borradores se guarda solo el descuento propio de la línea; el de venta queda en el encabezado.
        discountAmount: consume ? amounts.discountAmount : amounts.lineDiscount,
        lineTotal: consume ? amounts.lineTotal : amounts.gross - amounts.lineDiscount
      })
      if (!consume || !opts) return
      let allocations
      try {
        allocations = allocateBatches(this.ctx.repos.inventory.allocatableBatches(line.product.id), line.input.qty, opts.today)
      } catch (error) {
        if (error instanceof AppError && error.code === 'INSUFFICIENT_STOCK') {
          throw new AppError('INSUFFICIENT_STOCK', `«${line.product.name}»: ${error.message}`)
        }
        throw error
      }
      for (const alloc of allocations) {
        const batch = this.ctx.repos.inventory.findBatch(alloc.batchId)!
        const qtyAvailable = batch.qtyAvailable - alloc.qty
        this.ctx.repos.inventory.updateBatch(batch.id, {
          qtyAvailable,
          status: qtyAvailable === 0 ? 'depleted' : batch.status
        })
        this.ctx.repos.sales.insertDetailBatch({
          saleDetailId: detailId,
          batchId: batch.id,
          qty: alloc.qty,
          unitCost: alloc.unitCost,
          costAmount: lineAmount(alloc.qty, alloc.unitCost, line.product.factor)
        })
        this.ctx.repos.inventory.insertMovement({
          productId: line.product.id,
          batchId: batch.id,
          type: 'sale',
          qtyDelta: -alloc.qty,
          reason: null,
          refTable: 'sales',
          refId: saleId,
          userId: opts.actorId,
          createdAt: opts.nowIso
        })
      }
    })
  }

  /** Cobra el saldo de una venta tras una transferencia rechazada, en la misma sesión de caja. */
  collectBalance(actorId: number, input: unknown): CompleteSaleResult {
    const data = collectBalanceSchema.parse(input)
    const actor = this.access.require(actorId, 'sales.create')
    const now = this.ctx.clock.now().toISOString()
    const change = this.ctx.handle.transaction(() => {
      const register = this.cash.openRegisterOrThrow()
      const sale = this.ctx.repos.sales.summary(data.saleId)
      if (!sale || sale.status === 'held') throw notFound('La venta')
      if (sale.cashRegisterId !== register.id) throw new AppError('CONFLICT', 'La venta pertenece a otra sesión de caja')
      if (sale.balanceDue <= 0) throw new AppError('CONFLICT', 'La venta no tiene saldo por cobrar')
      const paid = this.payments.record(sale.id, sale.balanceDue, data.payments, actor, now)
      this.audit.log({
        userId: actor.userId,
        action: 'sale.balance_collected',
        module: 'sales',
        entity: 'sales',
        entityId: sale.id,
        oldData: { balanceDue: sale.balanceDue },
        newData: { collected: sale.balanceDue, payments: paid.paymentIds, change: paid.change },
        reason: `Saldo de ${formatMoney(sale.balanceDue)}`
      })
      return paid.change
    })
    return { sale: this.saleDto(data.saleId), change }
  }
}

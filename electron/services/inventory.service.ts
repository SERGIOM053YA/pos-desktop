import { STOCK_ALERT_PERMISSIONS } from '@shared/permissions'
import { adjustmentSchema, batchesQuerySchema, movementsQuerySchema, pagingSchema, stockReceiptSchema } from '@shared/schemas'
import type { BatchDto, InventoryAlerts, LowStockDto, LowStockSummary, MovementDto, ReceiptDto, ReceiptResult } from '@shared/types'
import type { BatchRow } from '../database/repositories/inventory.repository'
import { addDays, localDate } from '../lib/time'
import type { AccessService } from './access.service'
import type { AuditService } from './audit.service'
import { allocateBatches, isExpired, type Allocation } from './batch-allocator'
import type { ServiceContext } from './context'
import { AppError, notFound, validation } from './errors'
import type { SettingsService } from './settings.service'

/**
 * Inventario por lotes (RF-006, RF-007). Toda existencia vive en lotes; cada cambio deja un
 * movimiento con signo, usuario, motivo y lote, y una entrada de auditoría, en la misma transacción.
 */
export class InventoryService {
  constructor(
    private readonly ctx: ServiceContext,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService
  ) {}

  /** Fecha de hoy en la zona horaria del negocio (RNF-008). */
  today(): string {
    return localDate(this.ctx.clock.now(), this.settings.get('app.timezone'))
  }

  private toDto(b: BatchRow, today: string): BatchDto {
    return { ...b, isExpired: isExpired(b.expiresAt, today) }
  }

  stock(actorId: number, productId: number): number {
    this.access.require(actorId, 'products.view')
    return this.ctx.repos.inventory.stockOf(productId, this.today())
  }

  listBatches(actorId: number, input: unknown): BatchDto[] {
    const data = batchesQuerySchema.parse(input)
    this.access.require(actorId, 'inventory.view')
    const today = this.today()
    return this.ctx.repos.inventory.listBatches(data.productId, data.includeClosed).map((b) => this.toDto(b, today))
  }

  /** CA-007: una entrada crea un lote por línea y actualiza la existencia. */
  receive(actorId: number, input: unknown): ReceiptResult {
    const data = stockReceiptSchema.parse(input)
    const actor = this.access.require(actorId, 'inventory.receive')
    const today = this.today()

    data.items.forEach((item, index) => {
      const line = `Línea ${index + 1}`
      const product = this.ctx.repos.products.findRow(item.productId)
      if (!product) throw validation(`${line}: el producto no existe`)
      if (!product.isActive) throw validation(`${line}: «${product.name}» está inactivo`)
      if (product.isPerishable) {
        if (!item.expiresAt) throw validation(`${line}: «${product.name}» es perecedero y requiere fecha de caducidad`)
        if (item.expiresAt < today) {
          throw new AppError('EXPIRED_BATCH', `${line}: la fecha de caducidad ${item.expiresAt} ya pasó`)
        }
      } else if (item.expiresAt) {
        throw validation(`${line}: «${product.name}» no es perecedero; deja la caducidad vacía`)
      }
    })

    const now = this.ctx.clock.now().toISOString()
    return this.ctx.handle.transaction(() => {
      const folio = `E-${String(this.ctx.repos.sequences.next('receipt')).padStart(6, '0')}`
      const receiptId = this.ctx.repos.inventory.insertReceipt({
        folio,
        supplierName: data.supplierName,
        notes: data.notes,
        userId: actor.userId,
        receivedAt: now
      })
      const batchIds: number[] = []
      for (const item of data.items) {
        const batch = this.ctx.repos.inventory.insertBatch({
          productId: item.productId,
          lotNumber: item.lotNumber,
          qtyReceived: item.qty,
          qtyAvailable: item.qty,
          unitCost: item.unitCost,
          receivedAt: now,
          expiresAt: item.expiresAt,
          status: 'active'
        })
        batchIds.push(batch.id)
        this.ctx.repos.inventory.insertReceiptItem({
          receiptId,
          productId: item.productId,
          batchId: batch.id,
          qty: item.qty,
          unitCost: item.unitCost
        })
        this.ctx.repos.inventory.insertMovement({
          productId: item.productId,
          batchId: batch.id,
          type: 'receipt',
          qtyDelta: item.qty,
          reason: null,
          refTable: 'stock_receipts',
          refId: receiptId,
          userId: actor.userId,
          createdAt: now
        })
      }
      this.audit.log({
        userId: actor.userId,
        action: 'inventory.receipt_created',
        module: 'inventory',
        entity: 'stock_receipts',
        entityId: receiptId,
        newData: { folio, supplierName: data.supplierName, items: data.items, batchIds }
      })
      return { receiptId, folio, batchIds }
    })
  }

  /**
   * Ajustes y mermas (RN-016): exigen motivo y permiso inventory.adjust.
   * - adjust_in devuelve existencia a un lote vigente, sin superar lo recibido (para mercancía nueva se usa una entrada).
   * - adjust_out y waste nunca dejan el lote en negativo (RN-006). Un lote caducado solo sale así.
   */
  adjust(actorId: number, input: unknown): BatchDto {
    const data = adjustmentSchema.parse(input)
    const actor = this.access.require(actorId, 'inventory.adjust')
    const now = this.ctx.clock.now().toISOString()
    const today = this.today()
    return this.ctx.handle.transaction(() => {
      const batch = this.ctx.repos.inventory.findBatch(data.batchId)
      if (!batch) throw notFound('El lote')
      if (batch.status === 'written_off') throw new AppError('CONFLICT', 'El lote ya se dio de baja como merma')

      let qtyAvailable: number
      let status: BatchRow['status']
      if (data.type === 'adjust_in') {
        // DB-004: no se devuelve existencia a un lote caducado; solo puede salir como merma (RN-019).
        if (isExpired(batch.expiresAt, today)) {
          throw new AppError(
            'EXPIRED_BATCH',
            `El lote caducó el ${batch.expiresAt}; no admite entradas por ajuste. Solo puede darse de baja como merma.`
          )
        }
        qtyAvailable = batch.qtyAvailable + data.qty
        if (qtyAvailable > batch.qtyReceived) {
          throw new AppError(
            'CONFLICT',
            `El lote solo admite ${batch.qtyReceived - batch.qtyAvailable} más (lo recibido). Registra una entrada de mercancía.`
          )
        }
        status = 'active'
      } else {
        if (data.qty > batch.qtyAvailable) {
          throw new AppError('INSUFFICIENT_STOCK', `El lote solo tiene ${batch.qtyAvailable} disponibles`)
        }
        qtyAvailable = batch.qtyAvailable - data.qty
        status = qtyAvailable > 0 ? batch.status : data.type === 'waste' ? 'written_off' : 'depleted'
      }

      this.ctx.repos.inventory.updateBatch(batch.id, { qtyAvailable, status })
      const delta = data.type === 'adjust_in' ? data.qty : -data.qty
      const movementId = this.ctx.repos.inventory.insertMovement({
        productId: batch.productId,
        batchId: batch.id,
        type: data.type,
        qtyDelta: delta,
        reason: data.reason,
        refTable: null,
        refId: null,
        userId: actor.userId,
        createdAt: now
      })
      this.audit.log({
        userId: actor.userId,
        action: data.type === 'waste' ? 'inventory.waste' : 'inventory.adjusted',
        module: 'inventory',
        entity: 'inventory_batches',
        entityId: batch.id,
        oldData: { qtyAvailable: batch.qtyAvailable, status: batch.status },
        newData: { qtyAvailable, status, type: data.type, qtyDelta: delta, movementId },
        reason: data.reason
      })
      return this.toDto(this.ctx.repos.inventory.findBatch(batch.id)!, today)
    })
  }

  /**
   * Plan de consumo FEFO/FIFO para una cantidad. Lo usará SalesService dentro de su transacción;
   * aquí se expone para pruebas y para la vista previa de existencia vigente.
   */
  allocationFor(productId: number, qty: number): Allocation[] {
    return allocateBatches(this.ctx.repos.inventory.allocatableBatches(productId), qty, this.today())
  }

  alerts(actorId: number): InventoryAlerts {
    this.access.require(actorId, 'inventory.view')
    const today = this.today()
    const days = this.settings.get('inventory.expiry_alert_days')
    return {
      today,
      expiryAlertDays: days,
      lowStock: this.ctx.repos.inventory.lowStock(today),
      expiringSoon: this.ctx.repos.inventory.expiringSoon(today, addDays(today, days)),
      expired: this.ctx.repos.inventory.expired(today),
      depleted: this.ctx.repos.inventory.depleted(today, 50)
    }
  }

  /**
   * Bloque 4A · contador en vivo de stock bajo: mismo cálculo que `alerts().lowStock` (existencia vigente,
   * sin lotes caducados, solo productos activos), sin las consultas de lotes. Requiere inventory.view o products.view.
   */
  lowStockSummary(actorId: number): LowStockSummary {
    this.access.requireAny(actorId, STOCK_ALERT_PERMISSIONS)
    const today = this.today()
    const items = this.ctx.repos.inventory.lowStock(today)
    return { today, count: items.length, items }
  }

  /** Bloque 4A · de los productos indicados, los que están en stock bajo (para el aviso tras una venta). */
  lowStockAmong(productIds: Iterable<number>): LowStockDto[] {
    const ids = new Set(productIds)
    if (ids.size === 0) return []
    return this.ctx.repos.inventory.lowStock(this.today()).filter((l) => ids.has(l.productId))
  }

  movements(actorId: number, input: unknown): MovementDto[] {
    const data = movementsQuerySchema.parse(input ?? {})
    this.access.require(actorId, 'inventory.view')
    return this.ctx.repos.inventory.listMovements(data.productId ?? null, data.limit, data.offset)
  }

  receipts(actorId: number, input: unknown): ReceiptDto[] {
    const data = pagingSchema.parse(input ?? {})
    this.access.require(actorId, 'inventory.view')
    return this.ctx.repos.inventory.listReceipts(data.limit, data.offset)
  }
}

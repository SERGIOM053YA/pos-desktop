import { and, asc, eq, sql } from 'drizzle-orm'
import type { AlertBatchDto, LowStockDto, MovementDto, ReceiptDto } from '@shared/types'
import type { Db, Sqlite } from '../connection'
import { inventoryBatches, inventoryMovements, stockReceiptItems, stockReceipts } from '../schema'

export type BatchRow = typeof inventoryBatches.$inferSelect
export type NewBatchRow = typeof inventoryBatches.$inferInsert
export type NewMovementRow = typeof inventoryMovements.$inferInsert

/** Lotes, entradas y movimientos de inventario. Sin reglas de negocio. */
export class InventoryRepository {
  constructor(
    private readonly db: Db,
    private readonly sqlite: Sqlite
  ) {}

  insertBatch(values: NewBatchRow): BatchRow {
    return this.db.insert(inventoryBatches).values(values).returning().get()
  }

  findBatch(id: number): BatchRow | undefined {
    return this.db.select().from(inventoryBatches).where(eq(inventoryBatches.id, id)).get()
  }

  updateBatch(id: number, patch: Partial<Pick<BatchRow, 'qtyAvailable' | 'status'>>): void {
    this.db.update(inventoryBatches).set(patch).where(eq(inventoryBatches.id, id)).run()
  }

  listBatches(productId: number, includeClosed: boolean): BatchRow[] {
    const conditions = [eq(inventoryBatches.productId, productId)]
    if (!includeClosed) conditions.push(eq(inventoryBatches.status, 'active'))
    return this.db
      .select()
      .from(inventoryBatches)
      .where(and(...conditions))
      .orderBy(sql`${inventoryBatches.expiresAt} IS NULL`, asc(inventoryBatches.expiresAt), asc(inventoryBatches.receivedAt), asc(inventoryBatches.id))
      .all()
  }

  /** Candidatos para FEFO/FIFO: activos y con existencia. El asignador excluye los caducados. */
  allocatableBatches(productId: number): BatchRow[] {
    return this.db
      .select()
      .from(inventoryBatches)
      .where(
        and(
          eq(inventoryBatches.productId, productId),
          eq(inventoryBatches.status, 'active'),
          sql`${inventoryBatches.qtyAvailable} > 0`
        )
      )
      .orderBy(sql`${inventoryBatches.expiresAt} IS NULL`, asc(inventoryBatches.expiresAt), asc(inventoryBatches.receivedAt), asc(inventoryBatches.id))
      .all()
  }

  /** DB-004: existencia vendible; excluye lotes caducados respecto de `today` (YYYY-MM-DD). */
  stockOf(productId: number, today: string): number {
    const row = this.db
      .select({ stock: sql<number>`COALESCE(SUM(${inventoryBatches.qtyAvailable}), 0)` })
      .from(inventoryBatches)
      .where(
        and(
          eq(inventoryBatches.productId, productId),
          eq(inventoryBatches.status, 'active'),
          sql`(${inventoryBatches.expiresAt} IS NULL OR ${inventoryBatches.expiresAt} >= ${today})`
        )
      )
      .get()
    return row?.stock ?? 0
  }

  insertReceipt(values: typeof stockReceipts.$inferInsert): number {
    return this.db.insert(stockReceipts).values(values).returning({ id: stockReceipts.id }).get().id
  }

  insertReceiptItem(values: typeof stockReceiptItems.$inferInsert): void {
    this.db.insert(stockReceiptItems).values(values).run()
  }

  insertMovement(values: NewMovementRow): number {
    return this.db.insert(inventoryMovements).values(values).returning({ id: inventoryMovements.id }).get().id
  }

  listReceipts(limit: number, offset: number): ReceiptDto[] {
    return this.sqlite
      .prepare(
        `SELECT r.id, r.folio, r.supplier_name AS supplierName, r.notes, u.full_name AS userName,
                r.received_at AS receivedAt,
                (SELECT count(*) FROM stock_receipt_items i WHERE i.receipt_id = r.id) AS itemCount
         FROM stock_receipts r JOIN users u ON u.id = r.user_id
         ORDER BY r.id DESC LIMIT ? OFFSET ?`
      )
      .all(limit, offset) as ReceiptDto[]
  }

  listMovements(productId: number | null, limit: number, offset: number): MovementDto[] {
    const where = productId ? 'WHERE m.product_id = @productId' : ''
    return this.sqlite
      .prepare(
        `SELECT m.id, m.product_id AS productId, p.name AS productName, m.batch_id AS batchId,
                b.lot_number AS lotNumber, m.type, m.qty_delta AS qtyDelta, m.reason,
                m.ref_table AS refTable, m.ref_id AS refId, u.full_name AS userName, m.created_at AS createdAt,
                un.factor, un.base_unit AS baseUnit
         FROM inventory_movements m
         JOIN products p ON p.id = m.product_id
         JOIN units un ON un.id = p.unit_id
         JOIN users u ON u.id = m.user_id
         LEFT JOIN inventory_batches b ON b.id = m.batch_id
         ${where}
         ORDER BY m.id DESC LIMIT @limit OFFSET @offset`
      )
      .all(productId ? { productId, limit, offset } : { limit, offset }) as MovementDto[]
  }

  /**
   * RF-006: existencia vendible menor o igual a la mínima, solo productos activos.
   * DB-004: los lotes caducados no cuentan, para que no oculten la alerta de stock bajo.
   */
  lowStock(today: string): LowStockDto[] {
    return this.sqlite
      .prepare(
        `SELECT * FROM (
           SELECT p.id AS productId, p.name AS productName, p.internal_code AS internalCode, p.min_stock AS minStock,
                  un.factor, un.base_unit AS baseUnit,
                  COALESCE((SELECT SUM(b.qty_available) FROM inventory_batches b
                            WHERE b.product_id = p.id AND b.status = 'active'
                              AND (b.expires_at IS NULL OR b.expires_at >= @today)), 0) AS stock
           FROM products p JOIN units un ON un.id = p.unit_id
           WHERE p.is_active = 1
         ) WHERE stock <= minStock
         ORDER BY productName COLLATE NOCASE`
      )
      .all({ today }) as LowStockDto[]
  }

  private batchAlertSelect(where: string): string {
    return `SELECT b.id AS batchId, b.product_id AS productId, p.name AS productName, b.lot_number AS lotNumber,
                   b.qty_available AS qtyAvailable, b.expires_at AS expiresAt, un.factor, un.base_unit AS baseUnit,
                   CASE WHEN b.expires_at IS NULL THEN NULL
                        ELSE CAST(julianday(b.expires_at) - julianday(@today) AS INTEGER) END AS daysToExpire
            FROM inventory_batches b
            JOIN products p ON p.id = b.product_id
            JOIN units un ON un.id = p.unit_id
            WHERE ${where}`
  }

  /** Lotes activos con existencia que caducan entre hoy y hoy + N días (inclusive). */
  expiringSoon(today: string, until: string): AlertBatchDto[] {
    return this.sqlite
      .prepare(
        `${this.batchAlertSelect(
          `b.status = 'active' AND b.qty_available > 0 AND b.expires_at IS NOT NULL
           AND b.expires_at >= @today AND b.expires_at <= @until`
        )} ORDER BY b.expires_at, p.name`
      )
      .all({ today, until }) as AlertBatchDto[]
  }

  /** Lotes activos con existencia ya caducados: solo pueden salir como merma (RN-019). */
  expired(today: string): AlertBatchDto[] {
    return this.sqlite
      .prepare(
        `${this.batchAlertSelect(
          `b.status = 'active' AND b.qty_available > 0 AND b.expires_at IS NOT NULL AND b.expires_at < @today`
        )} ORDER BY b.expires_at, p.name`
      )
      .all({ today }) as AlertBatchDto[]
  }

  depleted(today: string, limit: number): AlertBatchDto[] {
    return this.sqlite
      .prepare(`${this.batchAlertSelect(`b.status = 'depleted'`)} ORDER BY b.id DESC LIMIT @limit`)
      .all({ today, limit }) as AlertBatchDto[]
  }
}

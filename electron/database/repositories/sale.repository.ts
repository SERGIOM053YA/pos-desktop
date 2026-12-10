import { and, eq } from 'drizzle-orm'
import type { HeldLineDto, HeldSaleDto, PaymentDto, SaleLineDto, SaleSummaryDto } from '@shared/types'
import type { Db, Sqlite } from '../connection'
import { payments, saleDetailBatches, saleDetails, sales } from '../schema'

export type SaleRow = typeof sales.$inferSelect
export type NewSaleRow = typeof sales.$inferInsert
export type SaleDetailRow = typeof saleDetails.$inferSelect
export type NewSaleDetailRow = typeof saleDetails.$inferInsert
export type PaymentRow = typeof payments.$inferSelect
export type NewPaymentRow = typeof payments.$inferInsert

type SummaryRaw = Omit<SaleSummaryDto, 'balanceDue' | 'hasPendingTransfer'> & { hasPendingTransfer: number }

const SUMMARY_SELECT = `
  SELECT s.id, s.folio, s.status, s.cash_register_id AS cashRegisterId, s.user_id AS userId, u.full_name AS userName,
         s.subtotal, s.discount_total AS discountTotal, s.total,
         COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.sale_id = s.id AND p.status <> 'rejected'), 0) AS paid,
         COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.sale_id = s.id AND p.status = 'confirmed'), 0) AS collected,
         EXISTS (SELECT 1 FROM payments p WHERE p.sale_id = s.id AND p.status = 'pending') AS hasPendingTransfer,
         (SELECT count(*) FROM sale_details d WHERE d.sale_id = s.id) AS itemCount,
         s.created_at AS createdAt, s.completed_at AS completedAt
  FROM sales s JOIN users u ON u.id = s.user_id`

const PAYMENT_SELECT = `
  SELECT p.id, p.sale_id AS saleId, s.folio AS saleFolio, p.method, p.amount, p.received_amount AS receivedAmount,
         p.change_amount AS changeAmount, p.bank_reference AS bankReference, p.transfer_at AS transferAt, p.status,
         ru.full_name AS registeredByName, vu.full_name AS verifiedByName, p.verified_at AS verifiedAt,
         p.created_at AS createdAt
  FROM payments p
  JOIN sales s ON s.id = p.sale_id
  JOIN users ru ON ru.id = p.registered_by
  LEFT JOIN users vu ON vu.id = p.verified_by`

function toSummary(raw: SummaryRaw): SaleSummaryDto {
  const owes = raw.status === 'completed' || raw.status === 'partially_refunded'
  return {
    ...raw,
    hasPendingTransfer: raw.hasPendingTransfer === 1,
    balanceDue: owes ? Math.max(0, raw.total - raw.paid) : 0
  }
}

/** Ventas, líneas, consumo de lotes y pagos. Sin reglas de negocio. */
export class SaleRepository {
  constructor(
    private readonly db: Db,
    private readonly sqlite: Sqlite
  ) {}

  insertSale(values: NewSaleRow): number {
    return this.db.insert(sales).values(values).returning({ id: sales.id }).get().id
  }

  updateSale(id: number, patch: Partial<NewSaleRow>): void {
    this.db.update(sales).set(patch).where(eq(sales.id, id)).run()
  }

  findSaleRow(id: number): SaleRow | undefined {
    return this.db.select().from(sales).where(eq(sales.id, id)).get()
  }

  insertDetail(values: NewSaleDetailRow): number {
    return this.db.insert(saleDetails).values(values).returning({ id: saleDetails.id }).get().id
  }

  /** Solo para borradores (ventas en espera): una venta confirmada nunca pierde sus líneas. */
  deleteHeldDetails(saleId: number): void {
    this.sqlite
      .prepare(`DELETE FROM sale_details WHERE sale_id = ? AND (SELECT status FROM sales WHERE id = ?) = 'held'`)
      .run(saleId, saleId)
  }

  /** Borra un borrador apartado. Las ventas confirmadas no se borran (RN-011). */
  deleteHeldSale(saleId: number): void {
    this.deleteHeldDetails(saleId)
    this.db.delete(sales).where(and(eq(sales.id, saleId), eq(sales.status, 'held'))).run()
  }

  insertDetailBatch(values: typeof saleDetailBatches.$inferInsert): void {
    this.db.insert(saleDetailBatches).values(values).run()
  }

  insertPayment(values: NewPaymentRow): number {
    return this.db.insert(payments).values(values).returning({ id: payments.id }).get().id
  }

  findPaymentRow(id: number): PaymentRow | undefined {
    return this.db.select().from(payments).where(eq(payments.id, id)).get()
  }

  updatePayment(id: number, patch: Partial<NewPaymentRow>): void {
    this.db.update(payments).set(patch).where(eq(payments.id, id)).run()
  }

  summary(id: number): SaleSummaryDto | undefined {
    const raw = this.sqlite.prepare(`${SUMMARY_SELECT} WHERE s.id = ?`).get(id) as SummaryRaw | undefined
    return raw ? toSummary(raw) : undefined
  }

  authorizedByName(id: number): string | null {
    const row = this.sqlite
      .prepare('SELECT u.full_name AS name FROM sales s JOIN users u ON u.id = s.authorized_by WHERE s.id = ?')
      .get(id) as { name: string } | undefined
    return row?.name ?? null
  }

  lines(saleId: number): SaleLineDto[] {
    return this.sqlite
      .prepare(
        `SELECT d.id, d.product_id AS productId, d.product_name AS productName, d.qty, d.unit_factor AS factor,
                un.base_unit AS baseUnit, d.unit_price AS unitPrice, d.price_type AS priceType,
                d.discount_amount AS discountAmount, d.line_total AS lineTotal, d.qty_refunded AS qtyRefunded,
                COALESCE((SELECT SUM(ri.amount) FROM refund_items ri WHERE ri.sale_detail_id = d.id), 0) AS refundedAmount
         FROM sale_details d
         JOIN products p ON p.id = d.product_id
         JOIN units un ON un.id = p.unit_id
         WHERE d.sale_id = ? ORDER BY d.id`
      )
      .all(saleId) as SaleLineDto[]
  }

  payments(saleId: number): PaymentDto[] {
    return this.sqlite.prepare(`${PAYMENT_SELECT} WHERE p.sale_id = ? ORDER BY p.id`).all(saleId) as PaymentDto[]
  }

  payment(paymentId: number): PaymentDto | undefined {
    return this.sqlite.prepare(`${PAYMENT_SELECT} WHERE p.id = ?`).get(paymentId) as PaymentDto | undefined
  }

  /** Ventas confirmadas (no borradores) de una sesión de caja; `userId` limita a las propias. */
  listByRegister(cashRegisterId: number, userId: number | null, limit: number, offset: number): SaleSummaryDto[] {
    const own = userId === null ? '' : 'AND s.user_id = @userId'
    const rows = this.sqlite
      .prepare(
        `${SUMMARY_SELECT} WHERE s.cash_register_id = @cashRegisterId AND s.status <> 'held' ${own}
         ORDER BY s.id DESC LIMIT @limit OFFSET @offset`
      )
      .all(userId === null ? { cashRegisterId, limit, offset } : { cashRegisterId, userId, limit, offset }) as SummaryRaw[]
    return rows.map(toSummary)
  }

  /** Ventas con saldo pendiente (transferencia rechazada) en una sesión de caja. */
  withBalanceDue(cashRegisterId: number): SaleSummaryDto[] {
    const rows = this.sqlite
      .prepare(
        `${SUMMARY_SELECT} WHERE s.cash_register_id = ? AND s.status IN ('completed','partially_refunded')
         AND s.total > COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.sale_id = s.id AND p.status <> 'rejected'), 0)
         ORDER BY s.id`
      )
      .all(cashRegisterId) as SummaryRaw[]
    return rows.map(toSummary)
  }

  listHeld(cashRegisterId: number): HeldSaleDto[] {
    const heads = this.sqlite
      .prepare(
        `SELECT s.id, u.full_name AS userName, s.created_at AS createdAt, s.total,
                (SELECT count(*) FROM sale_details d WHERE d.sale_id = s.id) AS itemCount,
                s.discount_total - COALESCE((SELECT SUM(d.discount_amount) FROM sale_details d WHERE d.sale_id = s.id), 0) AS saleDiscount
         FROM sales s JOIN users u ON u.id = s.user_id
         WHERE s.cash_register_id = ? AND s.status = 'held' ORDER BY s.id`
      )
      .all(cashRegisterId) as Array<Omit<HeldSaleDto, 'lines'>>
    const linesStmt = this.sqlite.prepare(
      `SELECT d.product_id AS productId, d.product_name AS productName, d.qty, d.unit_factor AS factor,
              un.base_unit AS baseUnit, d.price_type AS priceType, d.discount_amount AS discountAmount
       FROM sale_details d JOIN products p ON p.id = d.product_id JOIN units un ON un.id = p.unit_id
       WHERE d.sale_id = ? ORDER BY d.id`
    )
    return heads.map((h) => ({ ...h, lines: linesStmt.all(h.id) as HeldLineDto[] }))
  }

  heldCount(cashRegisterId: number): number {
    const row = this.sqlite
      .prepare(`SELECT count(*) AS n FROM sales WHERE cash_register_id = ? AND status = 'held'`)
      .get(cashRegisterId) as { n: number }
    return row.n
  }

  /** Transferencias pendientes; `cashRegisterId` null = todas. */
  pendingTransfers(cashRegisterId: number | null): PaymentDto[] {
    const where =
      cashRegisterId === null
        ? `WHERE p.status = 'pending'`
        : `WHERE p.status = 'pending' AND s.cash_register_id = @cashRegisterId`
    return this.sqlite
      .prepare(`${PAYMENT_SELECT} ${where} ORDER BY p.id`)
      .all(cashRegisterId === null ? {} : { cashRegisterId }) as PaymentDto[]
  }

  /** Id de una venta confirmada (no borrador) por su folio. */
  findIdByFolio(folio: string): number | undefined {
    const row = this.sqlite.prepare(`SELECT id FROM sales WHERE folio = ? AND status <> 'held'`).get(folio) as
      | { id: number }
      | undefined
    return row?.id
  }

  cancellation(saleId: number): { cancelledAt: string | null; cancelledByName: string | null; cancelReason: string | null } {
    return this.sqlite
      .prepare(
        `SELECT s.cancelled_at AS cancelledAt, u.full_name AS cancelledByName, s.cancel_reason AS cancelReason
         FROM sales s LEFT JOIN users u ON u.id = s.cancelled_by WHERE s.id = ?`
      )
      .get(saleId) as { cancelledAt: string | null; cancelledByName: string | null; cancelReason: string | null }
  }

  detailRows(saleId: number): SaleDetailRow[] {
    return this.db.select().from(saleDetails).where(eq(saleDetails.saleId, saleId)).orderBy(saleDetails.id).all()
  }

  updateDetail(id: number, patch: Partial<Pick<SaleDetailRow, 'qtyRefunded'>>): void {
    this.db.update(saleDetails).set(patch).where(eq(saleDetails.id, id)).run()
  }

  /** Lotes consumidos por una línea, en el orden en que se asignaron (FEFO/FIFO). */
  detailBatches(saleDetailId: number): Array<typeof saleDetailBatches.$inferSelect> {
    return this.db
      .select()
      .from(saleDetailBatches)
      .where(eq(saleDetailBatches.saleDetailId, saleDetailId))
      .orderBy(saleDetailBatches.id)
      .all()
  }

  paymentRows(saleId: number): PaymentRow[] {
    return this.db.select().from(payments).where(eq(payments.saleId, saleId)).orderBy(payments.id).all()
  }

  countBatchesForSale(saleId: number): number {
    const row = this.sqlite
      .prepare(
        `SELECT count(*) AS n FROM sale_detail_batches b JOIN sale_details d ON d.id = b.sale_detail_id WHERE d.sale_id = ?`
      )
      .get(saleId) as { n: number }
    return row.n
  }
}

import type { RefundDto, RefundItemDto } from '@shared/types'
import type { Db, Sqlite } from '../connection'
import { refundItems, refunds } from '../schema'

export type NewRefundRow = typeof refunds.$inferInsert
export type NewRefundItemRow = typeof refundItems.$inferInsert

type RefundHead = Omit<RefundDto, 'items'>
type RefundItemRaw = Omit<RefundItemDto, 'restock'> & { restock: number }

const REFUND_SELECT = `
  SELECT r.id, r.sale_id AS saleId, s.folio AS saleFolio, r.cash_register_id AS cashRegisterId, r.method, r.total,
         r.reason, u.full_name AS userName, au.full_name AS authorizedByName, r.created_at AS createdAt
  FROM refunds r
  JOIN sales s ON s.id = r.sale_id
  JOIN users u ON u.id = r.user_id
  LEFT JOIN users au ON au.id = r.authorized_by`

/** Devoluciones y sus partidas. Sin reglas de negocio. */
export class RefundRepository {
  constructor(
    private readonly db: Db,
    private readonly sqlite: Sqlite
  ) {}

  insert(values: NewRefundRow): number {
    return this.db.insert(refunds).values(values).returning({ id: refunds.id }).get().id
  }

  insertItem(values: NewRefundItemRow): void {
    this.db.insert(refundItems).values(values).run()
  }

  /** Importe ya devuelto de una venta. */
  refundedTotal(saleId: number): number {
    const row = this.sqlite.prepare('SELECT COALESCE(SUM(total), 0) AS t FROM refunds WHERE sale_id = ?').get(saleId) as {
      t: number
    }
    return row.t
  }

  /** Importe ya devuelto de una línea. */
  refundedAmountOfDetail(saleDetailId: number): number {
    const row = this.sqlite
      .prepare('SELECT COALESCE(SUM(amount), 0) AS t FROM refund_items WHERE sale_detail_id = ?')
      .get(saleDetailId) as { t: number }
    return row.t
  }

  private withItems(heads: RefundHead[]): RefundDto[] {
    const itemsStmt = this.sqlite.prepare(
      `SELECT ri.sale_detail_id AS saleDetailId, d.product_name AS productName, ri.qty, d.unit_factor AS factor,
              un.base_unit AS baseUnit, ri.amount, ri.restock
       FROM refund_items ri
       JOIN sale_details d ON d.id = ri.sale_detail_id
       JOIN products p ON p.id = d.product_id
       JOIN units un ON un.id = p.unit_id
       WHERE ri.refund_id = ? ORDER BY ri.id`
    )
    return heads.map((h) => ({
      ...h,
      items: (itemsStmt.all(h.id) as RefundItemRaw[]).map((i) => ({ ...i, restock: i.restock === 1 }))
    }))
  }

  dto(id: number): RefundDto | undefined {
    const head = this.sqlite.prepare(`${REFUND_SELECT} WHERE r.id = ?`).get(id) as RefundHead | undefined
    return head ? this.withItems([head])[0] : undefined
  }

  listBySale(saleId: number): RefundDto[] {
    return this.withItems(this.sqlite.prepare(`${REFUND_SELECT} WHERE r.sale_id = ? ORDER BY r.id`).all(saleId) as RefundHead[])
  }

  /** Devoluciones registradas en una sesión de caja; `userId` limita a las que hizo ese usuario. */
  listByRegister(cashRegisterId: number, userId: number | null): RefundDto[] {
    const own = userId === null ? '' : 'AND r.user_id = @userId'
    const rows = this.sqlite
      .prepare(`${REFUND_SELECT} WHERE r.cash_register_id = @cashRegisterId ${own} ORDER BY r.id DESC`)
      .all(userId === null ? { cashRegisterId } : { cashRegisterId, userId }) as RefundHead[]
    return this.withItems(rows)
  }
}

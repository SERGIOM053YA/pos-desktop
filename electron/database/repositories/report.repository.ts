import type { BaseUnit } from '@shared/units'
import type { ReportRegisterRow } from '@shared/types'
import type { Sqlite } from '../connection'

/** Rango UTC semiabierto [from, to) y, opcionalmente, un solo vendedor. */
export interface ReportScope {
  fromIso: string
  toIso: string
  userId: number | null
}

export interface ReportSaleRow {
  id: number
  userId: number
  userName: string
  completedAt: string
  total: number
  discountTotal: number
  /** Costo real de los lotes consumidos (sale_detail_batches.cost_amount). */
  cost: number
}

export interface ReportRefundRow {
  id: number
  saleId: number
  saleUserId: number
  saleUserName: string
  createdAt: string
  method: 'cash' | 'transfer'
  total: number
}

/** Movimiento de inventario de una devolución, con el costo de su lote. */
export interface ReportRefundMovement {
  refundId: number
  productId: number
  batchId: number
  type: 'refund' | 'waste'
  qtyDelta: number
  unitCost: number
  factor: number
}

export interface ReportDetailRow {
  productId: number
  productName: string
  factor: number
  baseUnit: BaseUnit
  qty: number
  lineTotal: number
  cost: number
}

export interface ReportRefundItemRow {
  refundId: number
  productId: number
  productName: string
  factor: number
  baseUnit: BaseUnit
  qty: number
  amount: number
}

export interface ReportPaymentAgg {
  method: 'cash' | 'transfer'
  status: 'confirmed' | 'pending' | 'rejected'
  amount: number
}

const LIVE = `('completed','partially_refunded','refunded')`

/** Consultas de solo lectura para reportes (RF-012). Sin reglas de negocio. */
export class ReportRepository {
  constructor(private readonly sqlite: Sqlite) {}

  private params(scope: ReportScope) {
    return scope.userId === null
      ? { from: scope.fromIso, to: scope.toIso }
      : { from: scope.fromIso, to: scope.toIso, userId: scope.userId }
  }

  private own(scope: ReportScope, column: string): string {
    return scope.userId === null ? '' : `AND ${column} = @userId`
  }

  sales(scope: ReportScope): ReportSaleRow[] {
    return this.sqlite
      .prepare(
        `SELECT s.id, s.user_id AS userId, u.full_name AS userName, s.completed_at AS completedAt, s.total,
                s.discount_total AS discountTotal,
                COALESCE((SELECT SUM(b.cost_amount) FROM sale_detail_batches b
                          JOIN sale_details d ON d.id = b.sale_detail_id WHERE d.sale_id = s.id), 0) AS cost
         FROM sales s JOIN users u ON u.id = s.user_id
         WHERE s.status IN ${LIVE} AND s.completed_at >= @from AND s.completed_at < @to ${this.own(scope, 's.user_id')}
         ORDER BY s.completed_at, s.id`
      )
      .all(this.params(scope)) as ReportSaleRow[]
  }

  cancelled(scope: ReportScope): { count: number; total: number } {
    return this.sqlite
      .prepare(
        `SELECT count(*) AS count, COALESCE(SUM(total), 0) AS total FROM sales s
         WHERE s.status = 'cancelled' AND s.completed_at >= @from AND s.completed_at < @to ${this.own(scope, 's.user_id')}`
      )
      .get(this.params(scope)) as { count: number; total: number }
  }

  /** Devoluciones registradas en el periodo; se atribuyen al vendedor de la venta original. */
  refunds(scope: ReportScope): ReportRefundRow[] {
    return this.sqlite
      .prepare(
        `SELECT r.id, r.sale_id AS saleId, s.user_id AS saleUserId, u.full_name AS saleUserName,
                r.created_at AS createdAt, r.method, r.total
         FROM refunds r JOIN sales s ON s.id = r.sale_id JOIN users u ON u.id = s.user_id
         WHERE r.created_at >= @from AND r.created_at < @to ${this.own(scope, 's.user_id')}
         ORDER BY r.id`
      )
      .all(this.params(scope)) as ReportRefundRow[]
  }

  refundMovements(refundIds: number[]): ReportRefundMovement[] {
    if (refundIds.length === 0) return []
    const stmt = this.sqlite.prepare(
      `SELECT m.ref_id AS refundId, m.product_id AS productId, m.batch_id AS batchId, m.type, m.qty_delta AS qtyDelta,
              b.unit_cost AS unitCost, un.factor
       FROM inventory_movements m
       JOIN inventory_batches b ON b.id = m.batch_id
       JOIN products p ON p.id = m.product_id
       JOIN units un ON un.id = p.unit_id
       WHERE m.ref_table = 'refunds' AND m.ref_id = ? AND m.type IN ('refund','waste')
       ORDER BY m.id`
    )
    return refundIds.flatMap((id) => stmt.all(id) as ReportRefundMovement[])
  }

  details(scope: ReportScope): ReportDetailRow[] {
    return this.sqlite
      .prepare(
        `SELECT d.product_id AS productId, d.product_name AS productName, d.unit_factor AS factor, un.base_unit AS baseUnit,
                d.qty, d.line_total AS lineTotal,
                COALESCE((SELECT SUM(b.cost_amount) FROM sale_detail_batches b WHERE b.sale_detail_id = d.id), 0) AS cost
         FROM sale_details d
         JOIN sales s ON s.id = d.sale_id
         JOIN products p ON p.id = d.product_id
         JOIN units un ON un.id = p.unit_id
         WHERE s.status IN ${LIVE} AND s.completed_at >= @from AND s.completed_at < @to ${this.own(scope, 's.user_id')}`
      )
      .all(this.params(scope)) as ReportDetailRow[]
  }

  refundItems(refundIds: number[]): ReportRefundItemRow[] {
    if (refundIds.length === 0) return []
    const stmt = this.sqlite.prepare(
      `SELECT ri.refund_id AS refundId, d.product_id AS productId, d.product_name AS productName, d.unit_factor AS factor,
              un.base_unit AS baseUnit, ri.qty, ri.amount
       FROM refund_items ri
       JOIN sale_details d ON d.id = ri.sale_detail_id
       JOIN products p ON p.id = d.product_id
       JOIN units un ON un.id = p.unit_id
       WHERE ri.refund_id = ?`
    )
    return refundIds.flatMap((id) => stmt.all(id) as ReportRefundItemRow[])
  }

  payments(scope: ReportScope): ReportPaymentAgg[] {
    return this.sqlite
      .prepare(
        `SELECT p.method, p.status, SUM(p.amount) AS amount
         FROM payments p JOIN sales s ON s.id = p.sale_id
         WHERE s.status IN ${LIVE} AND s.completed_at >= @from AND s.completed_at < @to ${this.own(scope, 's.user_id')}
         GROUP BY p.method, p.status`
      )
      .all(this.params(scope)) as ReportPaymentAgg[]
  }

  /** Sesiones de caja abiertas en el periodo; `userId` limita a las que abrió ese usuario. */
  registers(scope: ReportScope): ReportRegisterRow[] {
    return this.sqlite
      .prepare(
        `SELECT r.id, r.opened_at AS openedAt, r.closed_at AS closedAt, ou.full_name AS openedByName,
                cu.full_name AS closedByName, r.expected_cash AS expectedCash, r.counted_cash AS countedCash,
                r.difference, r.total_sales AS totalSales
         FROM cash_registers r
         JOIN users ou ON ou.id = r.opened_by
         LEFT JOIN users cu ON cu.id = r.closed_by
         WHERE r.opened_at >= @from AND r.opened_at < @to ${this.own(scope, 'r.opened_by')}
         ORDER BY r.id`
      )
      .all(this.params(scope)) as ReportRegisterRow[]
  }
}

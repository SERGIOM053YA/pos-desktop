import type { BaseUnit } from '@shared/units'
import type { ReportRegisterRow, SaleDetailStatus } from '@shared/types'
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

  /** Bloque 4B: una sola consulta para todas las devoluciones (sin N+1); los ids viajan como JSON. */
  refundMovements(refundIds: number[]): ReportRefundMovement[] {
    if (refundIds.length === 0) return []
    return this.sqlite
      .prepare(
        `SELECT m.ref_id AS refundId, m.product_id AS productId, m.batch_id AS batchId, m.type, m.qty_delta AS qtyDelta,
                b.unit_cost AS unitCost, un.factor
         FROM inventory_movements m
         JOIN inventory_batches b ON b.id = m.batch_id
         JOIN products p ON p.id = m.product_id
         JOIN units un ON un.id = p.unit_id
         WHERE m.ref_table = 'refunds' AND m.ref_id IN (SELECT value FROM json_each(@ids)) AND m.type IN ('refund','waste')
         ORDER BY m.id`
      )
      .all({ ids: JSON.stringify(refundIds) }) as ReportRefundMovement[]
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
    return this.sqlite
      .prepare(
        `SELECT ri.refund_id AS refundId, d.product_id AS productId, d.product_name AS productName, d.unit_factor AS factor,
                un.base_unit AS baseUnit, ri.qty, ri.amount
         FROM refund_items ri
         JOIN sale_details d ON d.id = ri.sale_detail_id
         JOIN products p ON p.id = d.product_id
         JOIN units un ON un.id = p.unit_id
         WHERE ri.refund_id IN (SELECT value FROM json_each(@ids))
         ORDER BY ri.refund_id, ri.id`
      )
      .all({ ids: JSON.stringify(refundIds) }) as ReportRefundItemRow[]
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

  /**
   * Sesiones de caja abiertas en el periodo; `userId` limita a las que abrió ese usuario. Bloque 4B: con
   * el detalle del corte calculado en la misma consulta (mismas reglas que `CashRepository.totals`).
   */
  registers(scope: ReportScope): ReportRegisterRow[] {
    const rows = this.sqlite
      .prepare(
        `SELECT r.id, r.status, r.opened_at AS openedAt, r.closed_at AS closedAt, ou.full_name AS openedByName,
                cu.full_name AS closedByName, r.expected_cash AS expectedCash, r.counted_cash AS countedCash,
                r.difference, r.total_sales AS totalSales, r.opening_amount AS openingAmount,
                COALESCE((SELECT SUM(p.amount) FROM payments p JOIN sales s ON s.id = p.sale_id
                          WHERE s.cash_register_id = r.id AND s.status NOT IN ('held','cancelled')
                            AND p.method = 'cash' AND p.status = 'confirmed'), 0) AS cashSales,
                COALESCE((SELECT SUM(p.amount) FROM payments p JOIN sales s ON s.id = p.sale_id
                          WHERE s.cash_register_id = r.id AND s.status NOT IN ('held','cancelled')
                            AND p.method = 'transfer' AND p.status = 'confirmed'), 0) AS transferSales,
                COALESCE((SELECT SUM(amount) FROM cash_movements WHERE cash_register_id = r.id AND type = 'in'), 0) AS movementsIn,
                COALESCE((SELECT SUM(amount) FROM cash_movements WHERE cash_register_id = r.id AND type = 'out'), 0) AS movementsOut,
                COALESCE((SELECT SUM(total) FROM refunds WHERE cash_register_id = r.id AND method = 'cash'), 0) AS cashRefunds,
                (SELECT count(*) FROM sales WHERE cash_register_id = r.id AND status NOT IN ('held','cancelled')) AS salesCount
         FROM cash_registers r
         JOIN users ou ON ou.id = r.opened_by
         LEFT JOIN users cu ON cu.id = r.closed_by
         WHERE r.opened_at >= @from AND r.opened_at < @to ${this.own(scope, 'r.opened_by')}
         ORDER BY r.id`
      )
      .all(this.params(scope)) as Array<Omit<ReportRegisterRow, 'expectedCashNow'>>
    return rows.map((r) => ({
      ...r,
      expectedCashNow: r.openingAmount + r.cashSales + r.movementsIn - r.movementsOut - r.cashRefunds
    }))
  }

  // -------------------------------------------------------------------------
  // Bloque 4B · ventas con detalle: tres consultas acotadas al mismo filtro (encabezados, pagos y líneas),
  // sin importar cuántos tickets haya. El servicio las agrupa en memoria.

  /** Ronda 2: el estado viaja como parámetro (@status), nunca interpolado en el SQL. */
  private detailWhere(scope: ReportScope, status: SaleDetailStatus | null): string {
    const statuses = status === null ? `s.status IN ${DETAIL_STATUSES}` : 's.status = @status'
    return `${statuses} AND s.completed_at >= @from AND s.completed_at < @to ${this.own(scope, 's.user_id')}`
  }

  private detailParams(scope: ReportScope, status: SaleDetailStatus | null) {
    return status === null ? this.params(scope) : { ...this.params(scope), status }
  }

  detailTickets(scope: ReportScope, status: SaleDetailStatus | null): DetailTicketRow[] {
    return this.sqlite
      .prepare(
        `SELECT s.id AS saleId, s.folio, s.completed_at AS completedAt, s.user_id AS userId, u.full_name AS userName,
                s.status, s.subtotal, s.discount_total AS discountTotal, s.total,
                COALESCE((SELECT SUM(r.total) FROM refunds r WHERE r.sale_id = s.id), 0) AS refunded
         FROM sales s JOIN users u ON u.id = s.user_id
         WHERE ${this.detailWhere(scope, status)}
         ORDER BY s.completed_at, s.id`
      )
      .all(this.detailParams(scope, status)) as DetailTicketRow[]
  }

  detailPayments(scope: ReportScope, status: SaleDetailStatus | null): DetailPaymentRow[] {
    return this.sqlite
      .prepare(
        `SELECT p.sale_id AS saleId, p.method, SUM(p.amount) AS amount
         FROM payments p JOIN sales s ON s.id = p.sale_id
         WHERE p.status <> 'rejected' AND ${this.detailWhere(scope, status)}
         GROUP BY p.sale_id, p.method
         ORDER BY p.sale_id, p.method`
      )
      .all(this.detailParams(scope, status)) as DetailPaymentRow[]
  }

  detailLines(scope: ReportScope, status: SaleDetailStatus | null): DetailLineRow[] {
    return this.sqlite
      .prepare(
        `SELECT d.id AS saleDetailId, d.sale_id AS saleId, d.product_id AS productId, d.product_name AS productName,
                d.unit_factor AS factor, un.base_unit AS baseUnit, d.qty, d.unit_price AS unitPrice,
                d.discount_amount AS discount, d.line_total AS lineTotal
         FROM sale_details d
         JOIN sales s ON s.id = d.sale_id
         JOIN products p ON p.id = d.product_id
         JOIN units un ON un.id = p.unit_id
         WHERE ${this.detailWhere(scope, status)}
         ORDER BY d.sale_id, d.id`
      )
      .all(this.detailParams(scope, status)) as DetailLineRow[]
  }

  /**
   * Bloque 4B · inventario valorizado de productos activos en una sola consulta. Las sumas de valor
   * (qty × costo) se leen como BigInt (`safeIntegers`) para que el servicio las redondee sin perder precisión.
   * DB-004: un lote cuenta como vendible si está activo y no ha caducado (`expires_at >= @today`, o sin caducidad).
   */
  inventory(today: string, until: string, categoryId: number | null): InventoryRawRow[] {
    const stmt = this.sqlite.prepare(
      `SELECT p.id AS productId, p.internal_code AS internalCode, p.name AS productName,
              p.category_id AS categoryId, c.name AS categoryName, un.code AS unitCode, un.factor, un.base_unit AS baseUnit,
              p.min_stock AS minStock, p.sale_price AS salePrice,
              COALESCE(SUM(CASE WHEN b.expires_at IS NULL OR b.expires_at >= @today THEN b.qty_available END), 0) AS stock,
              COALESCE(SUM(CASE WHEN b.expires_at IS NULL OR b.expires_at >= @today THEN b.qty_available * b.unit_cost END), 0) AS costRaw,
              COALESCE(SUM(CASE WHEN b.expires_at >= @today AND b.expires_at <= @until THEN b.qty_available END), 0) AS expiringQty,
              COUNT(CASE WHEN b.expires_at >= @today AND b.expires_at <= @until THEN 1 END) AS expiringBatches,
              COALESCE(SUM(CASE WHEN b.expires_at < @today THEN b.qty_available END), 0) AS expiredQty,
              COUNT(CASE WHEN b.expires_at < @today THEN 1 END) AS expiredBatches,
              COALESCE(SUM(CASE WHEN b.expires_at < @today THEN b.qty_available * b.unit_cost END), 0) AS expiredCostRaw
       FROM products p
       JOIN units un ON un.id = p.unit_id
       LEFT JOIN categories c ON c.id = p.category_id
       LEFT JOIN inventory_batches b ON b.product_id = p.id AND b.status = 'active' AND b.qty_available > 0
       WHERE p.is_active = 1 ${categoryId === null ? '' : 'AND p.category_id = @categoryId'}
       GROUP BY p.id
       ORDER BY p.name COLLATE NOCASE, p.id`
    )
    stmt.safeIntegers(true)
    const params = categoryId === null ? { today, until } : { today, until, categoryId }
    let rows: Array<Record<string, unknown>>
    try {
      rows = stmt.all(params) as Array<Record<string, unknown>>
    } catch (error) {
      // Ronda 2: Σ qty × costo fuera de 64 bits se informa como error controlado, no como SqliteError.
      if (error instanceof Error && /integer overflow/i.test(error.message)) throw new RangeError('Valorización fuera de rango')
      throw error
    }
    const num = (v: unknown): number => {
      const n = Number(v as bigint)
      if (!Number.isSafeInteger(n)) throw new RangeError('Cantidad fuera de rango')
      return n
    }
    return rows.map((r) => ({
      productId: num(r.productId),
      internalCode: r.internalCode as string,
      productName: r.productName as string,
      categoryId: r.categoryId === null ? null : num(r.categoryId),
      categoryName: (r.categoryName as string | null) ?? null,
      unitCode: r.unitCode as string,
      factor: num(r.factor),
      baseUnit: r.baseUnit as BaseUnit,
      minStock: num(r.minStock),
      salePrice: num(r.salePrice),
      stock: num(r.stock),
      costRaw: BigInt(r.costRaw as bigint),
      expiringQty: num(r.expiringQty),
      expiringBatches: num(r.expiringBatches),
      expiredQty: num(r.expiredQty),
      expiredBatches: num(r.expiredBatches),
      expiredCostRaw: BigInt(r.expiredCostRaw as bigint)
    }))
  }
}

const DETAIL_STATUSES = `('completed','partially_refunded','refunded','cancelled')`

export interface DetailTicketRow {
  saleId: number
  folio: string | null
  completedAt: string
  userId: number
  userName: string
  status: SaleDetailStatus
  subtotal: number
  discountTotal: number
  total: number
  refunded: number
}

export interface DetailPaymentRow {
  saleId: number
  method: 'cash' | 'transfer'
  amount: number
}

export interface DetailLineRow {
  saleDetailId: number
  saleId: number
  productId: number
  productName: string
  factor: number
  baseUnit: BaseUnit
  qty: number
  unitPrice: number
  discount: number
  lineTotal: number
}

export interface InventoryRawRow {
  productId: number
  internalCode: string
  productName: string
  categoryId: number | null
  categoryName: string | null
  unitCode: string
  factor: number
  baseUnit: BaseUnit
  minStock: number
  salePrice: number
  /** Existencia vendible (lotes activos no caducados), unidad base. */
  stock: number
  /** Σ qty_available × unit_cost de lotes vigentes (exacto, sin dividir entre el factor). */
  costRaw: bigint
  expiringQty: number
  expiringBatches: number
  expiredQty: number
  expiredBatches: number
  expiredCostRaw: bigint
}

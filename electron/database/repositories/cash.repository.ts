import { eq } from 'drizzle-orm'
import type { CashMovementDto, CashRegisterDto } from '@shared/types'
import type { Db, Sqlite } from '../connection'
import { cashMovements, cashRegisters } from '../schema'

export type CashRegisterRow = typeof cashRegisters.$inferSelect
export type NewCashRegisterRow = typeof cashRegisters.$inferInsert

export interface RegisterTotals {
  cashSales: number
  movementsIn: number
  movementsOut: number
  cashRefunds: number
  confirmedTransfers: number
  pendingTransfers: number
  pendingTransferCount: number
  salesCount: number
  salesTotal: number
}

const REGISTER_SELECT = `
  SELECT r.id, r.status, r.opened_by AS openedById, ou.full_name AS openedByName, r.opened_at AS openedAt,
         r.opening_amount AS openingAmount, r.opening_notes AS openingNotes, cu.full_name AS closedByName,
         r.closed_at AS closedAt, r.expected_cash AS expectedCash, r.counted_cash AS countedCash, r.difference,
         r.confirmed_transfers AS confirmedTransfers, r.total_sales AS totalSales, r.closing_notes AS closingNotes
  FROM cash_registers r
  JOIN users ou ON ou.id = r.opened_by
  LEFT JOIN users cu ON cu.id = r.closed_by`

/** Sesiones de caja y movimientos de efectivo. Sin reglas de negocio. */
export class CashRepository {
  constructor(
    private readonly db: Db,
    private readonly sqlite: Sqlite
  ) {}

  findOpenRow(): CashRegisterRow | undefined {
    return this.db.select().from(cashRegisters).where(eq(cashRegisters.status, 'open')).get()
  }

  findRow(id: number): CashRegisterRow | undefined {
    return this.db.select().from(cashRegisters).where(eq(cashRegisters.id, id)).get()
  }

  insert(values: NewCashRegisterRow): number {
    return this.db.insert(cashRegisters).values(values).returning({ id: cashRegisters.id }).get().id
  }

  update(id: number, patch: Partial<NewCashRegisterRow>): void {
    this.db.update(cashRegisters).set(patch).where(eq(cashRegisters.id, id)).run()
  }

  dto(id: number): CashRegisterDto | undefined {
    return this.sqlite.prepare(`${REGISTER_SELECT} WHERE r.id = ?`).get(id) as CashRegisterDto | undefined
  }

  list(limit: number, offset: number): CashRegisterDto[] {
    return this.sqlite
      .prepare(`${REGISTER_SELECT} ORDER BY r.id DESC LIMIT ? OFFSET ?`)
      .all(limit, offset) as CashRegisterDto[]
  }

  insertMovement(values: typeof cashMovements.$inferInsert): number {
    return this.db.insert(cashMovements).values(values).returning({ id: cashMovements.id }).get().id
  }

  movements(cashRegisterId: number): CashMovementDto[] {
    return this.sqlite
      .prepare(
        `SELECT m.id, m.cash_register_id AS cashRegisterId, m.type, m.amount, m.reason, u.full_name AS userName,
                m.created_at AS createdAt
         FROM cash_movements m JOIN users u ON u.id = m.user_id
         WHERE m.cash_register_id = ? ORDER BY m.id`
      )
      .all(cashRegisterId) as CashMovementDto[]
  }

  /**
   * Totales de una sesión. Las ventas en espera y las canceladas no cuentan; el efectivo cobrado
   * es `amount` del pago (recibido − cambio), nunca lo recibido (regla 17 de la v1.1).
   */
  totals(cashRegisterId: number): RegisterTotals {
    return this.sqlite
      .prepare(
        `SELECT
           COALESCE((SELECT SUM(p.amount) FROM payments p JOIN sales s ON s.id = p.sale_id
                     WHERE s.cash_register_id = @id AND s.status NOT IN ('held','cancelled')
                       AND p.method = 'cash' AND p.status = 'confirmed'), 0) AS cashSales,
           COALESCE((SELECT SUM(amount) FROM cash_movements WHERE cash_register_id = @id AND type = 'in'), 0) AS movementsIn,
           COALESCE((SELECT SUM(amount) FROM cash_movements WHERE cash_register_id = @id AND type = 'out'), 0) AS movementsOut,
           COALESCE((SELECT SUM(total) FROM refunds WHERE cash_register_id = @id AND method = 'cash'), 0) AS cashRefunds,
           COALESCE((SELECT SUM(p.amount) FROM payments p JOIN sales s ON s.id = p.sale_id
                     WHERE s.cash_register_id = @id AND s.status NOT IN ('held','cancelled')
                       AND p.method = 'transfer' AND p.status = 'confirmed'), 0) AS confirmedTransfers,
           COALESCE((SELECT SUM(p.amount) FROM payments p JOIN sales s ON s.id = p.sale_id
                     WHERE s.cash_register_id = @id AND s.status NOT IN ('held','cancelled')
                       AND p.status = 'pending'), 0) AS pendingTransfers,
           (SELECT count(*) FROM payments p JOIN sales s ON s.id = p.sale_id
            WHERE s.cash_register_id = @id AND s.status NOT IN ('held','cancelled') AND p.status = 'pending') AS pendingTransferCount,
           (SELECT count(*) FROM sales WHERE cash_register_id = @id AND status NOT IN ('held','cancelled')) AS salesCount,
           COALESCE((SELECT SUM(total) FROM sales WHERE cash_register_id = @id AND status NOT IN ('held','cancelled')), 0) AS salesTotal`
      )
      .get({ id: cashRegisterId }) as RegisterTotals
  }
}

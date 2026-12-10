import { sql } from 'drizzle-orm'
import { check, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { users } from './security'

export const cashRegisters = sqliteTable(
  'cash_registers',
  {
    id: integer('id').primaryKey(),
    status: text('status', { enum: ['open', 'closed'] }).notNull(),
    openedBy: integer('opened_by')
      .notNull()
      .references(() => users.id),
    openedAt: text('opened_at').notNull(),
    openingAmount: integer('opening_amount').notNull(),
    openingNotes: text('opening_notes'),
    closedBy: integer('closed_by').references(() => users.id),
    closedAt: text('closed_at'),
    expectedCash: integer('expected_cash'),
    countedCash: integer('counted_cash'),
    difference: integer('difference'),
    confirmedTransfers: integer('confirmed_transfers'),
    totalSales: integer('total_sales'),
    closingNotes: text('closing_notes')
  },
  (t) => [
    // RN-013: una sola sesión abierta por instalación.
    uniqueIndex('ux_one_open_register').on(t.status).where(sql`status = 'open'`),
    check('cash_registers_status_check', sql`status IN ('open','closed')`),
    check('cash_registers_opening_amount_check', sql`opening_amount >= 0`),
    check('cash_registers_counted_cash_check', sql`counted_cash >= 0`),
    check(
      'cash_registers_difference_notes_check',
      sql`difference IS NULL OR difference = 0 OR coalesce(length(trim(closing_notes)), 0) > 0`
    )
  ]
)

export const cashMovements = sqliteTable(
  'cash_movements',
  {
    id: integer('id').primaryKey(),
    cashRegisterId: integer('cash_register_id')
      .notNull()
      .references(() => cashRegisters.id),
    type: text('type', { enum: ['in', 'out'] }).notNull(),
    amount: integer('amount').notNull(),
    reason: text('reason').notNull(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id),
    createdAt: text('created_at').notNull()
  },
  () => [
    check('cash_movements_type_check', sql`type IN ('in','out')`),
    check('cash_movements_amount_check', sql`amount > 0`)
  ]
)

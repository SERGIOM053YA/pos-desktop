import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { cashRegisters } from './cash'
import { products } from './catalog'
import { inventoryBatches } from './inventory'
import { users } from './security'

export const sales = sqliteTable(
  'sales',
  {
    id: integer('id').primaryKey(),
    /** Se asigna al completar: V-000001. */
    folio: text('folio').unique(),
    cashRegisterId: integer('cash_register_id')
      .notNull()
      .references(() => cashRegisters.id),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id),
    status: text('status', {
      enum: ['held', 'completed', 'cancelled', 'partially_refunded', 'refunded']
    }).notNull(),
    subtotal: integer('subtotal').notNull(),
    discountTotal: integer('discount_total').notNull().default(0),
    total: integer('total').notNull(),
    authorizedBy: integer('authorized_by').references(() => users.id),
    createdAt: text('created_at').notNull(),
    completedAt: text('completed_at'),
    cancelledAt: text('cancelled_at'),
    cancelledBy: integer('cancelled_by').references(() => users.id),
    cancelReason: text('cancel_reason')
  },
  (t) => [
    index('idx_sales_completed').on(t.completedAt),
    index('idx_sales_register').on(t.cashRegisterId),
    check(
      'sales_status_check',
      sql`status IN ('held','completed','cancelled','partially_refunded','refunded')`
    ),
    check('sales_subtotal_check', sql`subtotal >= 0`),
    check('sales_discount_total_check', sql`discount_total >= 0`),
    check('sales_total_nonneg_check', sql`total >= 0`),
    check('sales_total_check', sql`total = subtotal - discount_total`)
  ]
)

export const saleDetails = sqliteTable(
  'sale_details',
  {
    id: integer('id').primaryKey(),
    saleId: integer('sale_id')
      .notNull()
      .references(() => sales.id),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    productName: text('product_name').notNull(),
    unitFactor: integer('unit_factor').notNull(),
    qty: integer('qty').notNull(),
    unitPrice: integer('unit_price').notNull(),
    priceType: text('price_type', { enum: ['retail', 'wholesale'] }).notNull(),
    discountAmount: integer('discount_amount').notNull().default(0),
    lineTotal: integer('line_total').notNull(),
    qtyRefunded: integer('qty_refunded').notNull().default(0)
  },
  () => [
    check('sale_details_qty_check', sql`qty > 0`),
    check('sale_details_unit_price_check', sql`unit_price >= 0`),
    check('sale_details_price_type_check', sql`price_type IN ('retail','wholesale')`),
    check('sale_details_discount_check', sql`discount_amount >= 0`),
    check('sale_details_line_total_check', sql`line_total >= 0`),
    check('sale_details_qty_refunded_check', sql`qty_refunded BETWEEN 0 AND qty`)
  ]
)

export const saleDetailBatches = sqliteTable(
  'sale_detail_batches',
  {
    id: integer('id').primaryKey(),
    saleDetailId: integer('sale_detail_id')
      .notNull()
      .references(() => saleDetails.id),
    batchId: integer('batch_id')
      .notNull()
      .references(() => inventoryBatches.id),
    qty: integer('qty').notNull(),
    unitCost: integer('unit_cost').notNull(),
    costAmount: integer('cost_amount').notNull()
  },
  () => [check('sale_detail_batches_qty_check', sql`qty > 0`)]
)

export const payments = sqliteTable(
  'payments',
  {
    id: integer('id').primaryKey(),
    saleId: integer('sale_id')
      .notNull()
      .references(() => sales.id),
    method: text('method', { enum: ['cash', 'transfer'] }).notNull(),
    amount: integer('amount').notNull(),
    receivedAmount: integer('received_amount'),
    changeAmount: integer('change_amount'),
    bankReference: text('bank_reference'),
    transferAt: text('transfer_at'),
    status: text('status', { enum: ['confirmed', 'pending', 'rejected'] }).notNull(),
    registeredBy: integer('registered_by')
      .notNull()
      .references(() => users.id),
    verifiedBy: integer('verified_by').references(() => users.id),
    verifiedAt: text('verified_at'),
    createdAt: text('created_at').notNull()
  },
  (t) => [
    index('idx_payments_pending').on(t.status).where(sql`status = 'pending'`),
    check('payments_method_check', sql`method IN ('cash','transfer')`),
    check('payments_amount_check', sql`amount > 0`),
    check('payments_status_check', sql`status IN ('confirmed','pending','rejected')`),
    check(
      'payments_cash_check',
      sql`method <> 'cash' OR (status = 'confirmed' AND received_amount IS NOT NULL AND change_amount IS NOT NULL AND received_amount - change_amount = amount)`
    ),
    check('payments_transfer_check', sql`method <> 'transfer' OR coalesce(length(trim(bank_reference)), 0) > 0`)
  ]
)

export const refunds = sqliteTable(
  'refunds',
  {
    id: integer('id').primaryKey(),
    saleId: integer('sale_id')
      .notNull()
      .references(() => sales.id),
    cashRegisterId: integer('cash_register_id')
      .notNull()
      .references(() => cashRegisters.id),
    method: text('method', { enum: ['cash', 'transfer'] }).notNull(),
    total: integer('total').notNull(),
    reason: text('reason').notNull(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id),
    authorizedBy: integer('authorized_by').references(() => users.id),
    createdAt: text('created_at').notNull()
  },
  () => [
    check('refunds_method_check', sql`method IN ('cash','transfer')`),
    check('refunds_total_check', sql`total > 0`)
  ]
)

export const refundItems = sqliteTable(
  'refund_items',
  {
    id: integer('id').primaryKey(),
    refundId: integer('refund_id')
      .notNull()
      .references(() => refunds.id),
    saleDetailId: integer('sale_detail_id')
      .notNull()
      .references(() => saleDetails.id),
    qty: integer('qty').notNull(),
    amount: integer('amount').notNull(),
    /** 1 = regresa al lote de origen; 0 = merma. */
    restock: integer('restock', { mode: 'boolean' }).notNull()
  },
  () => [
    check('refund_items_qty_check', sql`qty > 0`),
    check('refund_items_amount_check', sql`amount >= 0`),
    check('refund_items_restock_check', sql`restock IN (0,1)`)
  ]
)

import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { products } from './catalog'
import { users } from './security'

export const inventoryBatches = sqliteTable(
  'inventory_batches',
  {
    id: integer('id').primaryKey(),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    lotNumber: text('lot_number'),
    qtyReceived: integer('qty_received').notNull(),
    qtyAvailable: integer('qty_available').notNull(),
    /** Centavos por unidad comercial (pieza, kg o litro). */
    unitCost: integer('unit_cost').notNull(),
    receivedAt: text('received_at').notNull(),
    /** YYYY-MM-DD; NULL en no perecederos. */
    expiresAt: text('expires_at'),
    status: text('status', { enum: ['active', 'depleted', 'written_off'] })
      .notNull()
      .default('active')
  },
  (t) => [
    index('idx_batches_alloc').on(t.productId, t.status, t.expiresAt, t.receivedAt),
    check('inventory_batches_qty_received_check', sql`qty_received > 0`),
    check('inventory_batches_qty_available_check', sql`qty_available >= 0 AND qty_available <= qty_received`),
    check('inventory_batches_unit_cost_check', sql`unit_cost >= 0`),
    check('inventory_batches_status_check', sql`status IN ('active','depleted','written_off')`)
  ]
)

export const stockReceipts = sqliteTable('stock_receipts', {
  id: integer('id').primaryKey(),
  folio: text('folio').notNull().unique(),
  supplierName: text('supplier_name'),
  notes: text('notes'),
  userId: integer('user_id')
    .notNull()
    .references(() => users.id),
  receivedAt: text('received_at').notNull()
})

export const stockReceiptItems = sqliteTable(
  'stock_receipt_items',
  {
    id: integer('id').primaryKey(),
    receiptId: integer('receipt_id')
      .notNull()
      .references(() => stockReceipts.id),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    batchId: integer('batch_id')
      .notNull()
      .unique()
      .references(() => inventoryBatches.id),
    qty: integer('qty').notNull(),
    unitCost: integer('unit_cost').notNull()
  },
  () => [
    check('stock_receipt_items_qty_check', sql`qty > 0`),
    check('stock_receipt_items_unit_cost_check', sql`unit_cost >= 0`)
  ]
)

export const MOVEMENT_TYPES = ['receipt', 'sale', 'cancel', 'refund', 'adjust_in', 'adjust_out', 'waste'] as const

export const inventoryMovements = sqliteTable(
  'inventory_movements',
  {
    id: integer('id').primaryKey(),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    batchId: integer('batch_id').references(() => inventoryBatches.id),
    type: text('type', { enum: MOVEMENT_TYPES }).notNull(),
    qtyDelta: integer('qty_delta').notNull(),
    reason: text('reason'),
    refTable: text('ref_table'),
    refId: integer('ref_id'),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id),
    createdAt: text('created_at').notNull()
  },
  (t) => [
    index('idx_movements_product_date').on(t.productId, t.createdAt),
    check(
      'inventory_movements_type_check',
      sql`type IN ('receipt','sale','cancel','refund','adjust_in','adjust_out','waste')`
    ),
    check('inventory_movements_qty_delta_check', sql`qty_delta <> 0`),
    check(
      'inventory_movements_reason_check',
      sql`type NOT IN ('adjust_in','adjust_out','waste') OR coalesce(length(trim(reason)), 0) > 0`
    )
  ]
)

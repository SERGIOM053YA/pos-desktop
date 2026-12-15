import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const categories = sqliteTable(
  'categories',
  {
    id: integer('id').primaryKey(),
    // COLLATE NOCASE se agrega en la migración 0000.
    name: text('name').notNull().unique(),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true)
  },
  () => [check('categories_is_active_check', sql`is_active IN (0,1)`)]
)

export const units = sqliteTable(
  'units',
  {
    id: integer('id').primaryKey(),
    code: text('code').notNull().unique(),
    name: text('name').notNull(),
    baseUnit: text('base_unit', { enum: ['piece', 'g', 'ml'] }).notNull(),
    factor: integer('factor').notNull()
  },
  () => [
    check('units_base_unit_check', sql`base_unit IN ('piece','g','ml')`),
    check('units_factor_check', sql`factor > 0`)
  ]
)

export const products = sqliteTable(
  'products',
  {
    id: integer('id').primaryKey(),
    internalCode: text('internal_code').notNull().unique(),
    name: text('name').notNull(),
    description: text('description'),
    categoryId: integer('category_id').references(() => categories.id),
    unitId: integer('unit_id')
      .notNull()
      .references(() => units.id),
    purchasePriceRef: integer('purchase_price_ref').notNull().default(0),
    wholesalePrice: integer('wholesale_price'),
    salePrice: integer('sale_price').notNull(),
    minStock: integer('min_stock').notNull().default(0),
    isPerishable: integer('is_perishable', { mode: 'boolean' }).notNull().default(false),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    /** Bloque 4A (migración 0002): nombre `<uuid>.<ext>` en <userData>/product-images; nunca una ruta. */
    imagePath: text('image_path')
  },
  () => [
    // El índice por nombre con COLLATE NOCASE se crea en la migración 0001.
    check('products_name_check', sql`length(name) BETWEEN 2 AND 120`),
    check('products_purchase_price_check', sql`purchase_price_ref >= 0`),
    check('products_wholesale_price_check', sql`wholesale_price >= 0`),
    check('products_sale_price_check', sql`sale_price >= 0`),
    check('products_min_stock_check', sql`min_stock >= 0`),
    check('products_is_perishable_check', sql`is_perishable IN (0,1)`),
    check('products_is_active_check', sql`is_active IN (0,1)`)
  ]
)

export const productBarcodes = sqliteTable(
  'product_barcodes',
  {
    id: integer('id').primaryKey(),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    code: text('code').notNull().unique(),
    type: text('type', { enum: ['EAN13', 'UPCA', 'CODE128', 'INTERNAL'] }).notNull(),
    isPrimary: integer('is_primary', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull()
  },
  (t) => [
    index('idx_barcodes_product').on(t.productId),
    check('product_barcodes_type_check', sql`type IN ('EAN13','UPCA','CODE128','INTERNAL')`),
    check('product_barcodes_is_primary_check', sql`is_primary IN (0,1)`)
  ]
)

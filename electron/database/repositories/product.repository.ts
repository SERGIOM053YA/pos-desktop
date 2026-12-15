import { and, asc, desc, eq, ne, sql } from 'drizzle-orm'
import type { BarcodeDto, ProductDto } from '@shared/types'
import type { Db, Sqlite } from '../connection'
import { inventoryBatches, inventoryMovements, productBarcodes, products } from '../schema'

export type ProductRow = typeof products.$inferSelect
export type NewProductRow = typeof products.$inferInsert
export type BarcodeRow = typeof productBarcodes.$inferSelect

/**
 * DB-004: `stock` es la existencia vendible, es decir, lotes activos que no han caducado según la
 * fecha local del negocio (@today, YYYY-MM-DD). Un lote que caduca hoy todavía se vende (RN-019),
 * igual que en `batch-allocator.isExpired`. Toda consulta que use este SELECT debe pasar @today.
 * `extraJoin` permite añadir uniones (FTS) sin manipular el texto de la consulta.
 */
/** Existencia vigente de p (misma regla DB-004). Requiere @today. */
const CURRENT_STOCK = `COALESCE((SELECT SUM(b.qty_available) FROM inventory_batches b
                 WHERE b.product_id = p.id AND b.status = 'active'
                   AND (b.expires_at IS NULL OR b.expires_at >= @today)), 0)`

const productSelect = (extraJoin = ''): string => `
SELECT p.id, p.internal_code AS internalCode, p.name, p.description,
       p.category_id AS categoryId, c.name AS categoryName,
       p.unit_id AS unitId, u.code AS unitCode, u.name AS unitName, u.base_unit AS baseUnit, u.factor,
       p.purchase_price_ref AS purchasePriceRef, p.wholesale_price AS wholesalePrice, p.sale_price AS salePrice,
       p.min_stock AS minStock, p.is_perishable AS isPerishable, p.is_active AS isActive,
       ${CURRENT_STOCK} AS stock,
       (SELECT pb.code FROM product_barcodes pb WHERE pb.product_id = p.id
        ORDER BY pb.is_primary DESC, pb.id LIMIT 1) AS primaryBarcode,
       p.image_path AS imagePath,
       p.created_at AS createdAt, p.updated_at AS updatedAt
FROM products p
JOIN units u ON u.id = p.unit_id
LEFT JOIN categories c ON c.id = p.category_id${extraJoin ? ` ${extraJoin}` : ''}`

type RawProduct = Omit<ProductDto, 'isPerishable' | 'isActive'> & { isPerishable: number; isActive: number }

const mapProduct = (r: RawProduct): ProductDto => ({
  ...r,
  isPerishable: r.isPerishable === 1,
  isActive: r.isActive === 1
})

export interface ProductFilter {
  /** Fecha local del negocio (YYYY-MM-DD) para excluir lotes caducados del stock. */
  today: string
  categoryId?: number | null
  includeInactive: boolean
  /** Bloque 4A: solo productos con existencia vigente en su mínimo o por debajo (alerta de stock bajo). */
  lowStockOnly?: boolean
  limit: number
  offset: number
}

/**
 * Convierte texto libre en una expresión FTS5 segura: cada palabra se cita y se busca por prefijo.
 * "jamon   pav" → "jamon"* "pav"*. Devuelve null si no queda ninguna palabra.
 */
export function toFtsQuery(text: string): string | null {
  const tokens = text
    .split(/\s+/)
    .map((t) => t.replace(/["'*^:(){}[\]\\,.;+-]/g, ''))
    .filter((t) => t.length > 0)
  if (tokens.length === 0) return null
  return tokens.map((t) => `"${t}"*`).join(' ')
}

/** Productos y códigos de barras. Sin reglas de negocio. */
export class ProductRepository {
  constructor(
    private readonly db: Db,
    private readonly sqlite: Sqlite
  ) {}

  findRow(id: number): ProductRow | undefined {
    return this.db.select().from(products).where(eq(products.id, id)).get()
  }

  findDto(id: number, today: string): ProductDto | undefined {
    const row = this.sqlite.prepare(`${productSelect()} WHERE p.id = @id`).get({ id, today }) as RawProduct | undefined
    return row ? mapProduct(row) : undefined
  }

  findByInternalCode(code: string): ProductRow | undefined {
    return this.db.select().from(products).where(eq(products.internalCode, code)).get()
  }

  insert(values: NewProductRow): ProductRow {
    return this.db.insert(products).values(values).returning().get()
  }

  update(id: number, patch: Partial<NewProductRow>): void {
    this.db.update(products).set(patch).where(eq(products.id, id)).run()
  }

  hasMovements(productId: number): boolean {
    const row = this.db
      .select({ id: inventoryMovements.id })
      .from(inventoryMovements)
      .where(eq(inventoryMovements.productId, productId))
      .limit(1)
      .get()
    return row !== undefined
  }

  /** Lotes activos con existencia: impiden cambiar unidad o tipo perecedero. */
  hasActiveStock(productId: number): boolean {
    const row = this.db
      .select({ id: inventoryBatches.id })
      .from(inventoryBatches)
      .where(
        and(
          eq(inventoryBatches.productId, productId),
          eq(inventoryBatches.status, 'active'),
          sql`${inventoryBatches.qtyAvailable} > 0`
        )
      )
      .limit(1)
      .get()
    return row !== undefined
  }

  /** Producto por código exacto: primero código de barras, después código interno. */
  findIdByCode(code: string): number | undefined {
    const barcode = this.db
      .select({ productId: productBarcodes.productId })
      .from(productBarcodes)
      .where(eq(productBarcodes.code, code))
      .get()
    if (barcode) return barcode.productId
    const product = this.db
      .select({ id: products.id })
      .from(products)
      .where(eq(products.internalCode, code.toUpperCase()))
      .get()
    return product?.id
  }

  list(filter: ProductFilter): { items: ProductDto[]; total: number } {
    const where: string[] = []
    const params: Record<string, unknown> = { today: filter.today, limit: filter.limit, offset: filter.offset }
    if (!filter.includeInactive) where.push('p.is_active = 1')
    if (filter.categoryId) {
      where.push('p.category_id = @categoryId')
      params.categoryId = filter.categoryId
    }
    if (filter.lowStockOnly) where.push(`(${CURRENT_STOCK}) <= p.min_stock`)
    const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : ''
    const items = (
      this.sqlite
        .prepare(`${productSelect()}${whereSql} ORDER BY p.name COLLATE NOCASE LIMIT @limit OFFSET @offset`)
        .all(params) as RawProduct[]
    ).map(mapProduct)
    const countParams = { ...params }
    if (!filter.lowStockOnly) delete countParams.today
    delete countParams.limit
    delete countParams.offset
    const total = (this.sqlite.prepare(`SELECT count(*) AS n FROM products p${whereSql}`).get(countParams) as { n: number }).n
    return { items, total }
  }

  /** Bloque 4A: catálogo completo (activos e inactivos) para exportar, ordenado por nombre. */
  listAll(today: string): ProductDto[] {
    return (
      this.sqlite.prepare(`${productSelect()} ORDER BY p.name COLLATE NOCASE, p.id`).all({ today }) as RawProduct[]
    ).map(mapProduct)
  }

  /** Bloque 4A: nombres de imagen referenciados por algún producto (limpieza de huérfanas). */
  referencedImages(): Set<string> {
    const rows = this.sqlite.prepare('SELECT image_path AS imagePath FROM products WHERE image_path IS NOT NULL').all() as Array<{
      imagePath: string
    }>
    return new Set(rows.map((r) => r.imagePath))
  }

  /** Búsqueda FTS5 por nombre y descripción, ordenada por relevancia (riesgo 24). */
  searchText(ftsQuery: string, filter: ProductFilter): { items: ProductDto[]; total: number } {
    const where: string[] = []
    const params: Record<string, unknown> = { match: ftsQuery, today: filter.today, limit: filter.limit, offset: filter.offset }
    if (!filter.includeInactive) where.push('p.is_active = 1')
    if (filter.categoryId) {
      where.push('p.category_id = @categoryId')
      params.categoryId = filter.categoryId
    }
    if (filter.lowStockOnly) where.push(`(${CURRENT_STOCK}) <= p.min_stock`)
    const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : ''
    const ftsJoin = `JOIN (SELECT rowid AS fid, rank FROM products_fts WHERE products_fts MATCH @match) f ON f.fid = p.id`
    const items = (
      this.sqlite.prepare(`${productSelect(ftsJoin)}${whereSql} ORDER BY f.rank, p.name LIMIT @limit OFFSET @offset`).all(params) as RawProduct[]
    ).map(mapProduct)
    const countParams = { ...params }
    if (!filter.lowStockOnly) delete countParams.today
    delete countParams.limit
    delete countParams.offset
    const total = (
      this.sqlite.prepare(`SELECT count(*) AS n FROM products p ${ftsJoin}${whereSql}`).get(countParams) as { n: number }
    ).n
    return { items, total }
  }

  // --- Códigos de barras ---

  listBarcodes(productId: number): BarcodeDto[] {
    return this.db
      .select({
        id: productBarcodes.id,
        code: productBarcodes.code,
        type: productBarcodes.type,
        isPrimary: productBarcodes.isPrimary
      })
      .from(productBarcodes)
      .where(eq(productBarcodes.productId, productId))
      .orderBy(desc(productBarcodes.isPrimary), asc(productBarcodes.id))
      .all()
  }

  findBarcode(id: number): BarcodeRow | undefined {
    return this.db.select().from(productBarcodes).where(eq(productBarcodes.id, id)).get()
  }

  findBarcodeByCode(code: string): BarcodeRow | undefined {
    return this.db.select().from(productBarcodes).where(eq(productBarcodes.code, code)).get()
  }

  insertBarcode(values: typeof productBarcodes.$inferInsert): BarcodeRow {
    return this.db.insert(productBarcodes).values(values).returning().get()
  }

  deleteBarcode(id: number): void {
    this.db.delete(productBarcodes).where(eq(productBarcodes.id, id)).run()
  }

  /**
   * Marca un código como principal y quita la marca a los demás del producto.
   * DB-006: ambos UPDATE se acotan a `productId`; si el código no pertenece al producto no se
   * modifica nada y devuelve false. Debe llamarse dentro de una transacción.
   */
  setPrimaryBarcode(productId: number, barcodeId: number): boolean {
    const marked = this.db
      .update(productBarcodes)
      .set({ isPrimary: true })
      .where(and(eq(productBarcodes.id, barcodeId), eq(productBarcodes.productId, productId)))
      .run()
    if (marked.changes === 0) return false
    this.db
      .update(productBarcodes)
      .set({ isPrimary: false })
      .where(and(eq(productBarcodes.productId, productId), ne(productBarcodes.id, barcodeId)))
      .run()
    return true
  }
}

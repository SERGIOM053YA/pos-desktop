import { internalEan13, isValidCode128, isValidEan13, isValidUpcA } from '@shared/ean13'
import {
  addBarcodeSchema,
  barcodeIdSchema,
  findByCodeSchema,
  productCreateSchema,
  productIdSchema,
  productSearchSchema,
  productUpdateSchema,
  setProductActiveSchema
} from '@shared/schemas'
import type { BarcodeDto, ProductDetailDto, ProductDto, ProductSearchResult } from '@shared/types'
import { toFtsQuery } from '../database/repositories/product.repository'
import type { AccessService } from './access.service'
import type { AuditService } from './audit.service'
import type { ServiceContext } from './context'
import { AppError, forbidden, notFound, validation } from './errors'

type BarcodeType = BarcodeDto['type']

/** Valida el formato según el tipo de código (RF-005). */
export function validateBarcode(code: string, type: BarcodeType): string | null {
  switch (type) {
    case 'EAN13':
      return isValidEan13(code) ? null : 'EAN-13 inválido: deben ser 13 dígitos con dígito verificador correcto'
    case 'UPCA':
      return isValidUpcA(code) ? null : 'UPC-A inválido: deben ser 12 dígitos con dígito verificador correcto'
    case 'CODE128':
      return isValidCode128(code) ? null : 'Code 128 inválido: de 1 a 48 caracteres imprimibles'
    case 'INTERNAL':
      return isValidEan13(code) && code.startsWith('2') ? null : 'Código interno inválido: EAN-13 con prefijo 2'
  }
}

const PRICE_FIELDS = ['salePrice', 'wholesalePrice', 'purchasePriceRef'] as const

/** Catálogo de productos, precios (RF-003, RF-004) y códigos de barras (RF-005). */
export class ProductService {
  constructor(
    private readonly ctx: ServiceContext,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    /** Fecha local del negocio (YYYY-MM-DD): el stock mostrado excluye lotes caducados (DB-004). */
    private readonly today: () => string
  ) {}

  private now(): string {
    return this.ctx.clock.now().toISOString()
  }

  private assertCategory(categoryId: number | null | undefined): void {
    if (categoryId == null) return
    const category = this.ctx.repos.catalog.findCategory(categoryId)
    if (!category) throw validation('La categoría no existe', { categoryId: 'No existe' })
    if (!category.isActive) throw validation('La categoría está inactiva', { categoryId: 'Inactiva' })
  }

  private assertBarcodeFree(code: string): void {
    const existing = this.ctx.repos.products.findBarcodeByCode(code)
    if (existing !== undefined) {
      throw new AppError('BARCODE_TAKEN', `El código ${code} ya pertenece a otro producto`, { code: 'En uso' })
    }
  }

  /** Siguiente EAN-13 interno libre (prefijo 2), dentro de la transacción en curso. */
  private nextInternalBarcode(): string {
    for (;;) {
      const code = internalEan13(this.ctx.repos.sequences.next('internal_barcode'))
      if (this.ctx.repos.products.findBarcodeByCode(code) === undefined) return code
    }
  }

  private nextInternalCode(): string {
    for (;;) {
      const code = `P-${String(this.ctx.repos.sequences.next('product')).padStart(6, '0')}`
      if (!this.ctx.repos.products.findByInternalCode(code)) return code
    }
  }

  private detail(productId: number): ProductDetailDto {
    const product = this.ctx.repos.products.findDto(productId, this.today())
    if (!product) throw notFound('El producto')
    return {
      ...product,
      barcodes: this.ctx.repos.products.listBarcodes(productId),
      hasMovements: this.ctx.repos.products.hasMovements(productId)
    }
  }

  get(actorId: number, input: unknown): ProductDetailDto {
    const { productId } = productIdSchema.parse(input)
    this.access.require(actorId, 'products.view')
    return this.detail(productId)
  }

  /** Búsqueda por código exacto (primero) y por texto con FTS5. */
  search(actorId: number, input: unknown): ProductSearchResult {
    const data = productSearchSchema.parse(input ?? {})
    this.access.require(actorId, 'products.view')
    const today = this.today()
    const filter = {
      today,
      categoryId: data.categoryId ?? null,
      includeInactive: data.includeInactive,
      limit: data.limit,
      offset: data.offset
    }
    if (!data.query) return this.ctx.repos.products.list(filter)

    const exactId = this.ctx.repos.products.findIdByCode(data.query)
    const exact = exactId !== undefined ? this.ctx.repos.products.findDto(exactId, today) : undefined
    const exactVisible =
      exact && (filter.includeInactive || exact.isActive) && (!filter.categoryId || exact.categoryId === filter.categoryId)
        ? exact
        : undefined

    const fts = toFtsQuery(data.query)
    const text = fts ? this.ctx.repos.products.searchText(fts, filter) : { items: [], total: 0 }
    if (!exactVisible) return text
    const rest = text.items.filter((p) => p.id !== exactVisible.id)
    const alreadyCounted = rest.length !== text.items.length
    return {
      items: data.offset === 0 ? [exactVisible, ...rest].slice(0, data.limit) : rest,
      total: text.total + (alreadyCounted ? 0 : 1)
    }
  }

  /** Lectura por escáner (CA-005). Devuelve null si el código no está registrado. */
  findByCode(actorId: number, input: unknown): ProductDto | null {
    const { code } = findByCodeSchema.parse(input)
    this.access.require(actorId, 'products.view')
    const id = this.ctx.repos.products.findIdByCode(code)
    return id === undefined ? null : (this.ctx.repos.products.findDto(id, this.today()) ?? null)
  }

  create(actorId: number, input: unknown): ProductDetailDto {
    const data = productCreateSchema.parse(input)
    const actor = this.access.require(actorId, 'products.manage')
    if (!actor.permissions.has('prices.manage')) throw forbidden('Capturar precios requiere el permiso prices.manage')
    if ((data.barcodes.length > 0 || data.generateInternalBarcode) && !actor.permissions.has('barcodes.manage')) {
      throw forbidden('Asignar códigos de barras requiere el permiso barcodes.manage')
    }
    if (!this.ctx.repos.catalog.findUnit(data.unitId)) throw validation('La unidad no existe', { unitId: 'No existe' })
    this.assertCategory(data.categoryId)

    const seen = new Set<string>()
    for (const b of data.barcodes) {
      const error = validateBarcode(b.code, b.type)
      if (error) throw validation(error, { barcodes: error })
      if (seen.has(b.code)) throw validation(`El código ${b.code} está repetido`, { barcodes: 'Repetido' })
      seen.add(b.code)
    }

    const now = this.now()
    const id = this.ctx.handle.transaction(() => {
      let internalCode = data.internalCode
      if (internalCode) {
        if (this.ctx.repos.products.findByInternalCode(internalCode)) {
          throw new AppError('INTERNAL_CODE_TAKEN', `El código interno ${internalCode} ya existe`, { internalCode: 'En uso' })
        }
      } else {
        internalCode = this.nextInternalCode()
      }
      for (const b of data.barcodes) this.assertBarcodeFree(b.code)

      const product = this.ctx.repos.products.insert({
        internalCode,
        name: data.name,
        description: data.description,
        categoryId: data.categoryId,
        unitId: data.unitId,
        purchasePriceRef: data.purchasePriceRef,
        wholesalePrice: data.wholesalePrice,
        salePrice: data.salePrice,
        minStock: data.minStock,
        isPerishable: data.isPerishable,
        isActive: true,
        createdAt: now,
        updatedAt: now
      })
      const codes = data.barcodes.map((b) => ({ code: b.code, type: b.type }))
      if (data.generateInternalBarcode) codes.push({ code: this.nextInternalBarcode(), type: 'INTERNAL' })
      codes.forEach((b, i) =>
        this.ctx.repos.products.insertBarcode({
          productId: product.id,
          code: b.code,
          type: b.type,
          isPrimary: i === 0,
          createdAt: now
        })
      )
      this.audit.log({
        userId: actor.userId,
        action: 'product.created',
        module: 'products',
        entity: 'products',
        entityId: product.id,
        newData: { ...product, barcodes: codes.map((c) => c.code) }
      })
      return product.id
    })
    return this.detail(id)
  }

  update(actorId: number, input: unknown): ProductDetailDto {
    const data = productUpdateSchema.parse(input)
    const actor = this.access.require(actorId, 'products.manage')
    const current = this.ctx.repos.products.findRow(data.productId)
    if (!current) throw notFound('El producto')

    const priceChanges = PRICE_FIELDS.filter((f) => data[f] !== undefined && data[f] !== current[f])
    if (priceChanges.length > 0 && !actor.permissions.has('prices.manage')) {
      throw forbidden('Cambiar precios requiere el permiso prices.manage')
    }
    if (data.unitId !== undefined && data.unitId !== current.unitId) {
      if (!this.ctx.repos.catalog.findUnit(data.unitId)) throw validation('La unidad no existe', { unitId: 'No existe' })
      if (this.ctx.repos.products.hasMovements(current.id)) {
        throw new AppError('CONFLICT', 'No se puede cambiar la unidad de un producto con movimientos de inventario')
      }
    }
    if (data.isPerishable !== undefined && data.isPerishable !== current.isPerishable) {
      if (this.ctx.repos.products.hasActiveStock(current.id)) {
        throw new AppError('CONFLICT', 'No se puede cambiar si es perecedero mientras tenga lotes con existencia')
      }
    }
    if (data.categoryId !== undefined && data.categoryId !== current.categoryId) this.assertCategory(data.categoryId)

    const patch: Record<string, unknown> = {}
    const oldGeneral: Record<string, unknown> = {}
    const newGeneral: Record<string, unknown> = {}
    for (const key of ['name', 'description', 'categoryId', 'unitId', 'minStock', 'isPerishable'] as const) {
      if (data[key] !== undefined && data[key] !== current[key]) {
        patch[key] = data[key]
        oldGeneral[key] = current[key]
        newGeneral[key] = data[key]
      }
    }
    const oldPrices: Record<string, unknown> = {}
    const newPrices: Record<string, unknown> = {}
    for (const key of priceChanges) {
      patch[key] = data[key]
      oldPrices[key] = current[key]
      newPrices[key] = data[key]
    }
    if (Object.keys(patch).length === 0) return this.detail(current.id)

    this.ctx.handle.transaction(() => {
      this.ctx.repos.products.update(current.id, { ...patch, updatedAt: this.now() })
      if (Object.keys(newGeneral).length > 0) {
        this.audit.log({
          userId: actor.userId,
          action: 'product.updated',
          module: 'products',
          entity: 'products',
          entityId: current.id,
          oldData: oldGeneral,
          newData: newGeneral
        })
      }
      if (priceChanges.length > 0) {
        // RF-004: todo cambio de precio queda en auditoría con valor anterior y nuevo.
        this.audit.log({
          userId: actor.userId,
          action: 'product.price_changed',
          module: 'products',
          entity: 'products',
          entityId: current.id,
          oldData: oldPrices,
          newData: newPrices
        })
      }
    })
    return this.detail(current.id)
  }

  /** RN-017: los productos nunca se borran; solo se desactivan. */
  setActive(actorId: number, input: unknown): ProductDetailDto {
    const data = setProductActiveSchema.parse(input)
    const actor = this.access.require(actorId, 'products.manage')
    const current = this.ctx.repos.products.findRow(data.productId)
    if (!current) throw notFound('El producto')
    if (current.isActive === data.active) return this.detail(current.id)
    this.ctx.handle.transaction(() => {
      this.ctx.repos.products.update(current.id, { isActive: data.active, updatedAt: this.now() })
      this.audit.log({
        userId: actor.userId,
        action: data.active ? 'product.activated' : 'product.deactivated',
        module: 'products',
        entity: 'products',
        entityId: current.id,
        oldData: { isActive: current.isActive },
        newData: { isActive: data.active }
      })
    })
    return this.detail(current.id)
  }

  // --- Códigos de barras ---

  addBarcode(actorId: number, input: unknown): ProductDetailDto {
    const data = addBarcodeSchema.parse(input)
    const actor = this.access.require(actorId, 'barcodes.manage')
    const error = validateBarcode(data.code, data.type)
    if (error) throw validation(error, { code: error })
    if (!this.ctx.repos.products.findRow(data.productId)) throw notFound('El producto')
    this.ctx.handle.transaction(() => {
      this.assertBarcodeFree(data.code)
      const isFirst = this.ctx.repos.products.listBarcodes(data.productId).length === 0
      const barcode = this.ctx.repos.products.insertBarcode({
        productId: data.productId,
        code: data.code,
        type: data.type,
        isPrimary: isFirst,
        createdAt: this.now()
      })
      this.audit.log({
        userId: actor.userId,
        action: 'barcode.added',
        module: 'products',
        entity: 'product_barcodes',
        entityId: barcode.id,
        newData: { productId: data.productId, code: data.code, type: data.type }
      })
    })
    return this.detail(data.productId)
  }

  /** CA-006: genera un EAN-13 interno único con prefijo 2. */
  generateInternalBarcode(actorId: number, input: unknown): ProductDetailDto {
    const { productId } = productIdSchema.parse(input)
    const actor = this.access.require(actorId, 'barcodes.manage')
    if (!this.ctx.repos.products.findRow(productId)) throw notFound('El producto')
    this.ctx.handle.transaction(() => {
      const code = this.nextInternalBarcode()
      const isFirst = this.ctx.repos.products.listBarcodes(productId).length === 0
      const barcode = this.ctx.repos.products.insertBarcode({
        productId,
        code,
        type: 'INTERNAL',
        isPrimary: isFirst,
        createdAt: this.now()
      })
      this.audit.log({
        userId: actor.userId,
        action: 'barcode.generated',
        module: 'products',
        entity: 'product_barcodes',
        entityId: barcode.id,
        newData: { productId, code }
      })
    })
    return this.detail(productId)
  }

  removeBarcode(actorId: number, input: unknown): ProductDetailDto {
    const { barcodeId } = barcodeIdSchema.parse(input)
    const actor = this.access.require(actorId, 'barcodes.manage')
    const barcode = this.ctx.repos.products.findBarcode(barcodeId)
    if (!barcode) throw notFound('El código de barras')
    this.ctx.handle.transaction(() => {
      this.ctx.repos.products.deleteBarcode(barcode.id)
      if (barcode.isPrimary) {
        const next = this.ctx.repos.products.listBarcodes(barcode.productId)[0]
        if (next) this.ctx.repos.products.setPrimaryBarcode(barcode.productId, next.id)
      }
      this.audit.log({
        userId: actor.userId,
        action: 'barcode.removed',
        module: 'products',
        entity: 'product_barcodes',
        entityId: barcode.id,
        oldData: { productId: barcode.productId, code: barcode.code, type: barcode.type }
      })
    })
    return this.detail(barcode.productId)
  }

  setPrimaryBarcode(actorId: number, input: unknown): ProductDetailDto {
    const { barcodeId } = barcodeIdSchema.parse(input)
    const actor = this.access.require(actorId, 'barcodes.manage')
    const barcode = this.ctx.repos.products.findBarcode(barcodeId)
    if (!barcode) throw notFound('El código de barras')
    this.ctx.handle.transaction(() => {
      this.ctx.repos.products.setPrimaryBarcode(barcode.productId, barcode.id)
      this.audit.log({
        userId: actor.userId,
        action: 'barcode.primary_changed',
        module: 'products',
        entity: 'product_barcodes',
        entityId: barcode.id,
        newData: { productId: barcode.productId, code: barcode.code }
      })
    })
    return this.detail(barcode.productId)
  }
}

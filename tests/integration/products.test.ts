import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isValidEan13 } from '@shared/ean13'
import { AppError } from '../../electron/services/errors'
import { auditActions, createTestApp, type TestApp, unitId } from '../helpers/test-app'

async function codeOf(fn: () => unknown): Promise<string> {
  try {
    await fn()
    return 'OK'
  } catch (e) {
    if (e instanceof AppError) return e.code
    if (e && typeof e === 'object' && 'issues' in e) return 'ZOD'
    throw e
  }
}

describe('catálogo de productos (RF-003, RF-004, RF-005)', () => {
  let app: TestApp
  let adminId: number
  let sellerId: number
  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    sellerId = await app.createUser('seller', 'vende1')
  })
  afterEach(() => app.close())

  const jamon = () => ({
    name: 'Jamón de pavo',
    description: 'Rebanado, marca de la casa',
    unitId: unitId(app, 'kg'),
    salePrice: 18000,
    wholesalePrice: 16500,
    purchasePriceRef: 12000,
    minStock: 2000,
    isPerishable: true,
    barcodes: [{ code: '4006381333931', type: 'EAN13' as const }]
  })

  it('CA-004: registra producto con unidad, precios en centavos y código interno generado', () => {
    const p = app.services.products.create(adminId, jamon())
    expect(p.internalCode).toBe('P-000001')
    expect(p.salePrice).toBe(18000)
    expect(p.factor).toBe(1000)
    expect(p.baseUnit).toBe('g')
    expect(p.stock).toBe(0)
    expect(p.barcodes).toEqual([{ id: expect.any(Number), code: '4006381333931', type: 'EAN13', isPrimary: true }])
    expect(app.services.products.create(adminId, { ...jamon(), name: 'Otro', barcodes: [] }).internalCode).toBe('P-000002')
    expect(auditActions(app)).toContain('product.created')
  })

  it('RN-001: código interno duplicado', async () => {
    app.services.products.create(adminId, { ...jamon(), internalCode: 'jam-01', barcodes: [] })
    expect(await codeOf(() => app.services.products.create(adminId, { ...jamon(), internalCode: 'JAM-01', barcodes: [] }))).toBe(
      'INTERNAL_CODE_TAKEN'
    )
  })

  it('RN-002: un código de barras no puede pertenecer a dos productos', async () => {
    app.services.products.create(adminId, jamon())
    expect(await codeOf(() => app.services.products.create(adminId, { ...jamon(), name: 'Copia' }))).toBe('BARCODE_TAKEN')
    // Nada quedó a medias: solo existe un producto.
    expect(app.services.products.search(adminId, {}).total).toBe(1)
  })

  it('valida el dígito verificador y los códigos repetidos en la misma captura', async () => {
    expect(
      await codeOf(() => app.services.products.create(adminId, { ...jamon(), barcodes: [{ code: '4006381333932', type: 'EAN13' }] }))
    ).toBe('VALIDATION')
    expect(
      await codeOf(() =>
        app.services.products.create(adminId, {
          ...jamon(),
          barcodes: [
            { code: 'ANAQUEL-1', type: 'CODE128' },
            { code: 'ANAQUEL-1', type: 'CODE128' }
          ]
        })
      )
    ).toBe('VALIDATION')
  })

  it('CA-006: genera EAN-13 internos únicos con prefijo 2', () => {
    const a = app.services.products.create(adminId, { ...jamon(), barcodes: [], generateInternalBarcode: true })
    const b = app.services.products.generateInternalBarcode(adminId, { productId: a.id })
    const codes = b.barcodes.map((x) => x.code)
    expect(codes).toHaveLength(2)
    expect(new Set(codes).size).toBe(2)
    for (const c of codes) {
      expect(c.startsWith('2')).toBe(true)
      expect(isValidEan13(c)).toBe(true)
    }
  })

  it('el generador salta códigos internos que alguien ya capturó a mano', () => {
    const a = app.services.products.create(adminId, { ...jamon(), barcodes: [{ code: '2000000000015', type: 'INTERNAL' }] })
    const b = app.services.products.generateInternalBarcode(adminId, { productId: a.id })
    expect(b.barcodes.map((x) => x.code)).toContain('2000000000022')
  })

  it('el Vendedor solo consulta: no crea, no edita, no cambia precios', async () => {
    const p = app.services.products.create(adminId, jamon())
    expect(app.services.products.get(sellerId, { productId: p.id }).name).toBe('Jamón de pavo')
    expect(await codeOf(() => app.services.products.create(sellerId, jamon()))).toBe('FORBIDDEN')
    expect(await codeOf(() => app.services.products.update(sellerId, { productId: p.id, salePrice: 1 }))).toBe('FORBIDDEN')
    expect(await codeOf(() => app.services.products.addBarcode(sellerId, { productId: p.id, code: 'X1', type: 'CODE128' }))).toBe('FORBIDDEN')
  })

  it('cambiar precio exige prices.manage y queda auditado con valor anterior y nuevo', async () => {
    const p = app.services.products.create(adminId, jamon())
    // Un rol con products.manage pero sin prices.manage no puede tocar precios.
    const admin = app.services.users.listRoles(app.superadminId).find((r) => r.key === 'admin')!
    app.services.users.setRolePermissions(app.superadminId, {
      roleKey: 'admin',
      permissionKeys: admin.permissions.filter((k) => k !== 'prices.manage')
    })
    expect(await codeOf(() => app.services.products.update(adminId, { productId: p.id, salePrice: 19000 }))).toBe('FORBIDDEN')
    expect(app.services.products.update(adminId, { productId: p.id, name: 'Jamón de pavo premium' }).name).toBe('Jamón de pavo premium')

    const updated = app.services.products.update(app.superadminId, { productId: p.id, salePrice: 19000, wholesalePrice: null })
    expect(updated.salePrice).toBe(19000)
    expect(updated.wholesalePrice).toBeNull()
    const log = app.handle.sqlite
      .prepare("SELECT old_data, new_data FROM audit_logs WHERE action = 'product.price_changed'")
      .get() as { old_data: string; new_data: string }
    expect(JSON.parse(log.old_data)).toEqual({ salePrice: 18000, wholesalePrice: 16500 })
    expect(JSON.parse(log.new_data)).toEqual({ salePrice: 19000, wholesalePrice: null })
  })

  it('rechaza precios con decimales o negativos (dinero siempre en centavos enteros)', async () => {
    expect(await codeOf(() => app.services.products.create(adminId, { ...jamon(), salePrice: 180.5 }))).toBe('ZOD')
    expect(await codeOf(() => app.services.products.create(adminId, { ...jamon(), salePrice: -1 }))).toBe('ZOD')
  })

  it('no cambia la unidad de un producto con movimientos ni el tipo perecedero con existencia', async () => {
    const p = app.services.products.create(adminId, jamon())
    app.services.inventory.receive(adminId, {
      items: [{ productId: p.id, qty: 15000, unitCost: 12000, expiresAt: '2026-12-31' }]
    })
    expect(await codeOf(() => app.services.products.update(adminId, { productId: p.id, unitId: unitId(app, 'pza') }))).toBe('CONFLICT')
    expect(await codeOf(() => app.services.products.update(adminId, { productId: p.id, isPerishable: false }))).toBe('CONFLICT')
  })

  it('RN-017: desactivar en lugar de borrar; inactivos se ocultan de la búsqueda', () => {
    const p = app.services.products.create(adminId, jamon())
    app.services.products.setActive(adminId, { productId: p.id, active: false })
    expect(app.services.products.search(adminId, { query: 'jamon' }).items).toHaveLength(0)
    expect(app.services.products.search(adminId, { query: 'jamon', includeInactive: true }).items).toHaveLength(1)
  })

  it('categoría inexistente o inactiva se rechaza; nombres de categoría únicos sin importar acentos ni mayúsculas', async () => {
    const cat = app.services.catalog.createCategory(adminId, { name: 'Lácteos' })
    expect(await codeOf(() => app.services.catalog.createCategory(adminId, { name: 'LÁCTEOS' }))).toBe('CONFLICT')
    app.services.catalog.updateCategory(adminId, { categoryId: cat.id, active: false })
    expect(await codeOf(() => app.services.products.create(adminId, { ...jamon(), categoryId: cat.id }))).toBe('VALIDATION')
    expect(await codeOf(() => app.services.products.create(adminId, { ...jamon(), categoryId: 999 }))).toBe('VALIDATION')
    expect(await codeOf(() => app.services.catalog.createCategory(sellerId, { name: 'Bebidas' }))).toBe('FORBIDDEN')
  })
})

describe('búsqueda y escaneo', () => {
  let app: TestApp
  beforeEach(async () => {
    app = await createTestApp()
    const pza = unitId(app, 'pza')
    const kg = unitId(app, 'kg')
    const add = (name: string, description: string | null, code?: string) =>
      app.services.products.create(app.superadminId, {
        name,
        description,
        unitId: name.includes('granel') ? kg : pza,
        salePrice: 1000,
        barcodes: code ? [{ code, type: 'EAN13' as const }] : []
      })
    add('Leche entera 1 L', 'Lácteos', '4006381333931')
    add('Leche deslactosada 1 L', null)
    add('Azúcar estándar a granel', 'Endulzante')
    add('Café de olla', 'Molido, aroma canela')
  })
  afterEach(() => app.close())

  it('FTS5 ignora acentos y busca por prefijo de varias palabras', () => {
    const s = app.services.products
    expect(s.search(app.superadminId, { query: 'azucar' }).items.map((p) => p.name)).toEqual(['Azúcar estándar a granel'])
    expect(s.search(app.superadminId, { query: 'lech desl' }).items.map((p) => p.name)).toEqual(['Leche deslactosada 1 L'])
    expect(s.search(app.superadminId, { query: 'leche' }).total).toBe(2)
    expect(s.search(app.superadminId, { query: 'canela' }).items).toHaveLength(1) // descripción
  })

  it('caracteres especiales no rompen la consulta FTS', () => {
    for (const q of ['"', 'leche*', 'AND OR NOT', '(café)', "o'hara", '-', 'NEAR(']) {
      expect(() => app.services.products.search(app.superadminId, { query: q })).not.toThrow()
    }
  })

  it('el código exacto aparece primero', () => {
    const r = app.services.products.search(app.superadminId, { query: '4006381333931' })
    expect(r.items[0]!.name).toBe('Leche entera 1 L')
    const byInternal = app.services.products.search(app.superadminId, { query: 'p-000004' })
    expect(byInternal.items[0]!.name).toBe('Café de olla')
  })

  it('el escaneo devuelve el producto o null si no está registrado', () => {
    expect(app.services.products.findByCode(app.superadminId, { code: '4006381333931' })!.name).toBe('Leche entera 1 L')
    expect(app.services.products.findByCode(app.superadminId, { code: '0000000000000' })).toBeNull()
  })

  it('al renombrar un producto el índice FTS se actualiza', () => {
    const cafe = app.services.products.findByCode(app.superadminId, { code: 'P-000004' })!
    app.services.products.update(app.superadminId, { productId: cafe.id, name: 'Chocolate de mesa', description: null })
    expect(app.services.products.search(app.superadminId, { query: 'cafe' }).items).toHaveLength(0)
    expect(app.services.products.search(app.superadminId, { query: 'chocolate' }).items).toHaveLength(1)
  })

  it('quitar el código principal promueve el siguiente', () => {
    const leche = app.services.products.findByCode(app.superadminId, { code: '4006381333931' })!
    let detail = app.services.products.addBarcode(app.superadminId, { productId: leche.id, code: '036000291452', type: 'UPCA' })
    const primary = detail.barcodes.find((b) => b.isPrimary)!
    detail = app.services.products.removeBarcode(app.superadminId, { barcodeId: primary.id })
    expect(detail.barcodes).toEqual([expect.objectContaining({ code: '036000291452', isPrimary: true })])
  })

  it('RNF-001: búsqueda en menos de 500 ms con 20,000 productos', () => {
    const insert = app.handle.sqlite.prepare(
      "INSERT INTO products (internal_code, name, description, unit_id, sale_price, created_at, updated_at) VALUES (?, ?, ?, 1, 100, 'a', 'a')"
    )
    const words = ['galleta', 'refresco', 'jabon', 'aceite', 'frijol', 'arroz', 'atun', 'sopa', 'cereal', 'yogur']
    app.handle.transaction(() => {
      for (let i = 0; i < 20000; i++) insert.run(`S-${i}`, `${words[i % 10]} variedad ${i}`, `presentacion ${i % 37}`)
    })
    const start = performance.now()
    const r = app.services.products.search(app.superadminId, { query: 'refresco varie', limit: 50 })
    const elapsed = performance.now() - start
    expect(r.total).toBe(2000)
    expect(r.items).toHaveLength(50)
    expect(elapsed).toBeLessThan(500)
    const scanStart = performance.now()
    expect(app.services.products.findByCode(app.superadminId, { code: 'S-19999' })).not.toBeNull()
    expect(performance.now() - scanStart).toBeLessThan(200)
  })
})

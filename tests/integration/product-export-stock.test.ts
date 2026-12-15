import { chmodSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import ExcelJS from 'exceljs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { safeFileName } from '@shared/file-name'
import { IPC } from '@shared/ipc'
import type { CompleteSaleInput } from '@shared/schemas'
import type { Result } from '@shared/result'
import type { LowStockSummary } from '@shared/types'
import { allHandlers } from '../../electron/ipc'
import { createInvoker, type IpcDeps, type Logger } from '../../electron/ipc/handler'
import { SessionManager } from '../../electron/session'
import { writeExportFile } from '../../electron/services/export-file'
import { buildCatalogWorkbook, EXPORT_COLUMNS, neutralizeFormula } from '../../electron/services/product-export.service'
import { makeTempDir, removeTempDir } from '../helpers/temp-dir'
import { auditActions, createTestApp, DEFAULT_PASSWORD, SUPERADMIN, type TestApp, unitId } from '../helpers/test-app'

/** Bloque 4A · exportación del catálogo a Excel y alertas de stock mínimo. */

const HEADERS = [
  'SKU / Código interno',
  'Código de barras principal',
  'Nombre',
  'Categoría',
  'Unidad',
  'Costo',
  'Precio venta',
  'Stock vigente',
  'Stock mínimo',
  'Estado'
]

async function readWorkbook(buffer: Buffer) {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buffer as unknown as ArrayBuffer)
  return wb
}

describe('neutralizeFormula y safeFileName', () => {
  it('antepone apóstrofo a =, +, -, @, tabulador y retorno de carro; lo demás queda igual', () => {
    for (const v of ['=1+1', '+52 55', '-2', '@SUM(A1)', '\tx', '\rx', '=HYPERLINK("http://x","clic")']) {
      expect(neutralizeFormula(v)).toBe(`'${v}`)
    }
    for (const v of ['Jabón', '', ' =1', "'=ya", '7501000111015', 'a=b']) expect(neutralizeFormula(v)).toBe(v)
  })

  it('safeFileName: quita rutas y caracteres inválidos y rechaza nombres vacíos, puntos o reservados', () => {
    expect(safeFileName('catalogo-2026-12-09', '.xlsx', 'catalogo')).toBe('catalogo-2026-12-09.xlsx')
    expect(safeFileName('..\\..\\Windows\\win', '.xlsx', 'catalogo')).toBe('win.xlsx')
    expect(safeFileName('a/b:c*d?"e<f>g|h', '.xlsx', 'catalogo')).toBe('bcdefgh.xlsx')
    expect(safeFileName('reporte.xlsx', '.xlsx', 'catalogo')).toBe('reporte.xlsx')
    for (const bad of ['.', '..', '...', '', '   ', 'CON', 'nul', 'COM1', 'lpt9', 'x'.repeat(200), 'a\u0000b']) {
      const out = safeFileName(bad, '.xlsx', 'catalogo')
      expect(out, JSON.stringify(bad)).toMatch(/^[^\\/:*?"<>|\u0000-\u001f]+\.xlsx$/)
      expect(out).not.toMatch(/^\.+\.xlsx$/)
      expect(out.length).toBeLessThanOrEqual(125)
    }
    expect(safeFileName('..', '.xlsx', 'catalogo')).toBe('catalogo.xlsx')
    expect(safeFileName('CON', '.xlsx', 'catalogo')).toBe('catalogo.xlsx')
  })
})

describe('exportar catálogo a Excel (products:exportExcel)', () => {
  let app: TestApp
  let saved: Array<{ name: string; content: Buffer }>
  let cancel: boolean
  let deps: IpcDeps
  let call: <T>(channel: string, input?: unknown) => Promise<Result<T>>

  beforeEach(async () => {
    app = await createTestApp()
    saved = []
    cancel = false
    const logger: Logger = { info: () => {}, error: () => {} }
    deps = {
      services: app.services,
      session: new SessionManager(app.clock, () => 30),
      logger,
      system: {
        pickBackupFile: async () => null,
        restartAfterRestore: () => {},
        saveExcelFile: async (name, content) => {
          if (cancel) return null
          saved.push({ name, content })
          return `C:\\Users\\x\\Documents\\${name}`
        }
      }
    }
    const invoke = createInvoker(deps)
    const handlers = new Map(allHandlers(deps).map((d) => [d.channel, invoke(d)]))
    call = async <T,>(channel: string, input?: unknown) => (await handlers.get(channel)!(input)) as Result<T>
  })
  afterEach(() => app.close())

  const login = (username: string, password: string) => call(IPC.auth.login, { username, password })

  it('genera un .xlsx válido: hoja Productos, encabezados, formatos, stock vigente sin caducados y sin fórmulas', async () => {
    const s = app.services
    const cat = s.catalog.createCategory(app.superadminId, { name: '=cmd|calc!A1' })
    const jamon = s.products.create(app.superadminId, {
      name: 'Jamón de pavo',
      unitId: unitId(app, 'kg'),
      salePrice: 18000,
      purchasePriceRef: 12050,
      minStock: 500,
      isPerishable: true,
      categoryId: cat.id
    })
    const peligroso = s.products.create(app.superadminId, {
      name: '=HYPERLINK("http://malo","clic")',
      unitId: unitId(app, 'pza'),
      salePrice: 2500,
      minStock: 3,
      barcodes: [{ code: '7501000111015', type: 'EAN13' }]
    })
    const inactivo = s.products.create(app.superadminId, { name: '@Inactivo', unitId: unitId(app, 'pza'), salePrice: 100 })
    s.products.setActive(app.superadminId, { productId: inactivo.id, active: false })
    s.inventory.receive(app.superadminId, {
      items: [
        { productId: jamon.id, qty: 1000, unitCost: 12000, expiresAt: '2026-12-10' },
        { productId: jamon.id, qty: 1250, unitCost: 12000, expiresAt: '2026-12-30' },
        { productId: peligroso.id, qty: 7, unitCost: 1500 }
      ]
    })
    // El primer lote del jamón caduca: ya no cuenta en el stock vigente.
    app.clock.set('2026-12-12T18:00:00.000Z')

    expect(await login(SUPERADMIN.username, SUPERADMIN.password)).toMatchObject({ ok: true })
    const r = await call<string>(IPC.products.exportExcel)
    expect(r).toEqual({ ok: true, data: 'C:\\Users\\x\\Documents\\catalogo-productos-2026-12-12.xlsx' })
    expect(saved).toHaveLength(1)
    expect(saved[0]!.name).toBe('catalogo-productos-2026-12-12.xlsx')
    // Un .xlsx es un ZIP (PK\x03\x04).
    expect(saved[0]!.content.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]))

    const wb = await readWorkbook(saved[0]!.content)
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Productos'])
    const sheet = wb.getWorksheet('Productos')!
    const header = sheet.getRow(1)
    expect(HEADERS.map((_, i) => header.getCell(i + 1).value)).toEqual(HEADERS)
    expect(EXPORT_COLUMNS.map((c) => c.header)).toEqual(HEADERS)
    for (let i = 1; i <= HEADERS.length; i++) {
      expect(header.getCell(i).font?.bold).toBe(true)
      expect(header.getCell(i).fill).toMatchObject({ type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF6' } })
      expect(sheet.getColumn(i).width).toBeGreaterThanOrEqual(10)
    }
    // exceljs normaliza el rango al leer: encabezados A1 a J1 (10 columnas).
    expect(sheet.autoFilter).toBe('A1:J1')
    expect(sheet.rowCount).toBe(4)

    const rows = new Map<string, ExcelJS.Row>()
    for (let n = 2; n <= sheet.rowCount; n++) rows.set(String(sheet.getRow(n).getCell(3).value), sheet.getRow(n))

    const j = rows.get('Jamón de pavo')!
    expect(j.getCell(1).value).toBe(jamon.internalCode)
    expect(j.getCell(4).value).toBe("'=cmd|calc!A1")
    expect(j.getCell(5).value).toBe('Kilogramo')
    expect(j.getCell(6).value).toBe(120.5)
    expect(j.getCell(6).numFmt).toBe('"$"#,##0.00')
    expect(j.getCell(7).value).toBe(180)
    expect(j.getCell(7).numFmt).toBe('"$"#,##0.00')
    expect(j.getCell(8).value).toBe(1.25) // 1.000 kg caducado excluido
    expect(j.getCell(8).numFmt).toBe('#,##0.000')
    expect(j.getCell(9).value).toBe(0.5)
    expect(j.getCell(10).value).toBe('Activo')

    const p = rows.get(`'=HYPERLINK("http://malo","clic")`)!
    expect(p.getCell(2).value).toBe('7501000111015')
    expect(p.getCell(8).value).toBe(7)
    expect(p.getCell(8).numFmt).toBe('#,##0')
    expect(p.getCell(9).value).toBe(3)
    expect(p.getCell(4).value).toBe('') // sin categoría

    const i = rows.get("'@Inactivo")!
    expect(i.getCell(10).value).toBe('Inactivo')

    // Ninguna celda del libro es fórmula ni texto que empiece con un disparador.
    sheet.eachRow((row) =>
      row.eachCell((cell) => {
        expect(cell.type).not.toBe(ExcelJS.ValueType.Formula)
        if (typeof cell.value === 'string') expect(cell.value).not.toMatch(/^[=+\-@\t\r]/)
      })
    )

    const audit = app.handle.sqlite.prepare("SELECT new_data AS d FROM audit_logs WHERE action = 'products.exported'").all() as Array<{ d: string }>
    expect(audit).toHaveLength(1)
    expect(JSON.parse(audit[0]!.d)).toMatchObject({ format: 'xlsx', file: 'catalogo-productos-2026-12-12.xlsx', rows: 3 })
  })

  it('cancelar el diálogo devuelve null y no audita; sin acción de sistema es CONFLICT', async () => {
    await login(SUPERADMIN.username, SUPERADMIN.password)
    cancel = true
    expect(await call(IPC.products.exportExcel)).toEqual({ ok: true, data: null })
    expect(auditActions(app)).not.toContain('products.exported')
    const bare = createInvoker({ ...deps, system: undefined })
    const handlers = allHandlers({ ...deps, system: undefined })
    await bare(handlers.find((h) => h.channel === IPC.auth.login)!)({ username: SUPERADMIN.username, password: SUPERADMIN.password })
    expect(await bare(handlers.find((h) => h.channel === IPC.products.exportExcel)!)(undefined)).toMatchObject({ ok: false, code: 'CONFLICT' })
  })

  it('RBAC: sin products.view se rechaza antes de abrir el diálogo; sin sesión también', async () => {
    expect(await call(IPC.products.exportExcel)).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' })
    const sellerId = await app.createUser('seller', 'vende1')
    app.handle.sqlite
      .prepare(
        "DELETE FROM role_permissions WHERE role_id = (SELECT id FROM roles WHERE key = 'seller') AND permission_id = (SELECT id FROM permissions WHERE key = 'products.view')"
      )
      .run()
    await app.services.auth.changePassword(sellerId, { currentPassword: DEFAULT_PASSWORD, newPassword: 'NuevaClave9' })
    const logged = await login('vende1', 'NuevaClave9')
    expect(logged.ok).toBe(true)
    expect(await call(IPC.products.exportExcel)).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(saved).toEqual([])
  })

  it('catálogo vacío: solo encabezados', async () => {
    const wb = await readWorkbook(await buildCatalogWorkbook([]))
    const sheet = wb.getWorksheet('Productos')!
    expect(sheet.rowCount).toBe(1)
    expect(sheet.getRow(1).getCell(10).value).toBe('Estado')
  })
})

describe('alertas de stock mínimo (inventory:lowStock y aviso tras la venta)', () => {
  let app: TestApp
  let adminId: number
  let sellerId: number

  beforeEach(async () => {
    app = await createTestApp()
    adminId = await app.createUser('admin', 'gerente')
    sellerId = await app.createUser('seller', 'vende1')
  })
  afterEach(() => app.close())

  it('cuenta los productos activos en o bajo su mínimo, sin lotes caducados', () => {
    const s = app.services
    const leche = s.products.create(adminId, { name: 'Leche', unitId: unitId(app, 'pza'), salePrice: 2800, minStock: 5, isPerishable: true }).id
    const arroz = s.products.create(adminId, { name: 'Arroz', unitId: unitId(app, 'pza'), salePrice: 3000, minStock: 5 }).id
    const frijol = s.products.create(adminId, { name: 'Frijol', unitId: unitId(app, 'pza'), salePrice: 3500, minStock: 2 }).id
    s.inventory.receive(adminId, {
      items: [
        { productId: leche, qty: 10, unitCost: 2000, expiresAt: '2026-12-10' },
        { productId: arroz, qty: 5, unitCost: 2000 },
        { productId: frijol, qty: 9, unitCost: 2000 }
      ]
    })
    let summary = s.inventory.lowStockSummary(adminId)
    expect(summary.items.map((i) => i.productName)).toEqual(['Arroz'])
    expect(summary.count).toBe(1)
    // La leche caduca: su existencia vigente pasa a 0 y entra en la alerta.
    app.clock.set('2026-12-11T18:00:00.000Z')
    summary = s.inventory.lowStockSummary(adminId)
    expect(summary).toMatchObject({ today: '2026-12-11', count: 2 })
    expect(summary.items.map((i) => [i.productName, i.stock, i.minStock])).toEqual([
      ['Arroz', 5, 5],
      ['Leche', 0, 5]
    ])
    // Igual que la alerta existente de Inventario.
    expect(s.inventory.alerts(adminId).lowStock).toEqual(summary.items)
    // Un producto inactivo no cuenta.
    s.products.setActive(adminId, { productId: arroz, active: false })
    expect(s.inventory.lowStockSummary(adminId).count).toBe(1)
  })

  it('ronda 3: products.search con lowStockOnly devuelve exactamente los productos del aviso (destino del contador)', () => {
    const s = app.services
    const leche = s.products.create(adminId, { name: 'Leche', unitId: unitId(app, 'pza'), salePrice: 2800, minStock: 5, isPerishable: true }).id
    const arroz = s.products.create(adminId, { name: 'Arroz', unitId: unitId(app, 'pza'), salePrice: 3000, minStock: 5 }).id
    const frijol = s.products.create(adminId, { name: 'Frijol', unitId: unitId(app, 'pza'), salePrice: 3500, minStock: 2 }).id
    s.inventory.receive(adminId, {
      items: [
        { productId: leche, qty: 10, unitCost: 2000, expiresAt: '2026-12-10' },
        { productId: arroz, qty: 5, unitCost: 2000 },
        { productId: frijol, qty: 9, unitCost: 2000 }
      ]
    })
    const low = (extra: Record<string, unknown> = {}) => s.products.search(sellerId, { lowStockOnly: true, ...extra })
    expect(low()).toMatchObject({ total: 1, items: [{ id: arroz }] })
    expect(s.products.search(sellerId, {}).total).toBe(3)
    app.clock.set('2026-12-11T18:00:00.000Z')
    const ids = (r: { items: Array<{ id: number }> }) => r.items.map((i) => i.id).sort()
    expect(ids(low())).toEqual(s.inventory.lowStockSummary(adminId).items.map((i) => i.productId).sort())
    expect(low().total).toBe(2)
    // Combina con texto (FTS) y con el código exacto: el frijol no está bajo mínimo.
    expect(ids(low({ query: 'Leche' }))).toEqual([leche])
    expect(low({ query: 'Frijol' }).total).toBe(0)
    const frijolCode = s.products.get(adminId, { productId: frijol }).internalCode
    expect(low({ query: frijolCode }).items).toEqual([])
    expect(s.products.search(sellerId, { query: frijolCode }).items.map((i) => i.id)).toEqual([frijol])
    // Paginación coherente con el total filtrado.
    expect(low({ limit: 1 })).toMatchObject({ total: 2, items: [expect.anything()] })
  })
  it('RBAC: el contador requiere inventory.view o products.view (mismo criterio que el aviso tras la venta)', async () => {
    // El vendedor tiene products.view: lo ve. Sin ninguno de los dos permisos, FORBIDDEN.
    expect(app.services.inventory.lowStockSummary(sellerId)).toMatchObject({ count: 0 })
    app.handle.sqlite
      .prepare(
        "DELETE FROM role_permissions WHERE role_id = (SELECT id FROM roles WHERE key = 'seller') AND permission_id = (SELECT id FROM permissions WHERE key = 'products.view')"
      )
      .run()
    expect(() => app.services.inventory.lowStockSummary(sellerId)).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }))
    const logger: Logger = { info: () => {}, error: () => {} }
    const deps: IpcDeps = { services: app.services, session: new SessionManager(app.clock, () => 30), logger }
    const invoke = createInvoker(deps)
    const h = allHandlers(deps)
    const login = invoke(h.find((d) => d.channel === IPC.auth.login)!)
    const low = invoke(h.find((d) => d.channel === IPC.inventory.lowStock)!)
    expect(await low(undefined)).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' })
    await app.services.auth.changePassword(sellerId, { currentPassword: DEFAULT_PASSWORD, newPassword: 'NuevaClave9' })
    await app.services.auth.changePassword(adminId, { currentPassword: DEFAULT_PASSWORD, newPassword: 'NuevaClave9' })
    await login({ username: 'vende1', password: 'NuevaClave9' })
    expect(await low(undefined)).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    await login({ username: 'gerente', password: 'NuevaClave9' })
    const r = (await low(undefined)) as Result<LowStockSummary>
    expect(r).toMatchObject({ ok: true, data: { count: 0, items: [] } })
  })

  it('la venta informa qué productos vendidos quedaron en su mínimo, solo a quien puede ver existencias', async () => {
    const s = app.services
    const jabon = s.products.create(adminId, { name: 'Jabón', unitId: unitId(app, 'pza'), salePrice: 2500, minStock: 3 }).id
    const cloro = s.products.create(adminId, { name: 'Cloro', unitId: unitId(app, 'pza'), salePrice: 3000, minStock: 1 }).id
    const otro = s.products.create(adminId, { name: 'Escoba', unitId: unitId(app, 'pza'), salePrice: 5000, minStock: 10 }).id
    s.inventory.receive(adminId, {
      items: [
        { productId: jabon, qty: 5, unitCost: 1500 },
        { productId: cloro, qty: 10, unitCost: 1500 },
        { productId: otro, qty: 1, unitCost: 1500 }
      ]
    })
    s.cash.open(adminId, { openingAmount: 0 })
    const sale = (productId: number, qty: number) =>
      ({ lines: [{ productId, qty }], payments: { cashReceived: 100000, transfers: [] } }) as CompleteSaleInput

    // Cloro no llega al mínimo; Escoba ya estaba bajo pero no se vendió: no se avisa.
    const r1 = await s.sales.complete(sellerId, sale(cloro, 2))
    expect(r1.lowStock).toEqual([])
    const r2 = await s.sales.complete(sellerId, sale(jabon, 2))
    expect(r2.lowStock).toEqual([expect.objectContaining({ productId: jabon, productName: 'Jabón', stock: 3, minStock: 3 })])

    // Sin products.view ni inventory.view: la venta se completa, pero sin datos de existencias.
    app.handle.sqlite
      .prepare(
        "DELETE FROM role_permissions WHERE role_id = (SELECT id FROM roles WHERE key = 'seller') AND permission_id = (SELECT id FROM permissions WHERE key = 'products.view')"
      )
      .run()
    const r3 = await s.sales.complete(sellerId, sale(jabon, 1))
    expect(r3.sale.total).toBe(2500)
    expect(r3.lowStock).toEqual([])
  })

  it('ronda 2: si el cálculo del aviso falla después del commit, la venta se informa como exitosa (sin cobro doble)', async () => {
    const s = app.services
    const jabon = s.products.create(adminId, { name: 'Jabón', unitId: unitId(app, 'pza'), salePrice: 2500, minStock: 3 }).id
    s.inventory.receive(adminId, { items: [{ productId: jabon, qty: 5, unitCost: 1500 }] })
    s.cash.open(adminId, { openingAmount: 0 })
    const spy = vi.spyOn(s.inventory, 'lowStockAmong').mockImplementation(() => {
      throw new Error('SQLITE_BUSY simulado')
    })
    const r = await s.sales.complete(adminId, { lines: [{ productId: jabon, qty: 4 }], payments: { cashReceived: 10000, transfers: [] } } as CompleteSaleInput)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(r.sale.total).toBe(10000)
    expect(r.lowStock).toEqual([])
    const sales = app.handle.sqlite.prepare("SELECT count(*) AS n FROM sales WHERE status = 'completed'").get() as { n: number }
    expect(sales.n).toBe(1)
  })
})

describe('ronda 2: escritura del archivo exportado (writeExportFile)', () => {
  let dir: string
  beforeEach(() => {
    dir = makeTempDir('pos-xlsx-')
  })
  afterEach(() => {
    for (const f of readdirSync(dir)) chmodSync(join(dir, f), 0o666)
    removeTempDir(dir)
  })

  it('escribe la ruta elegida y agrega .xlsx si falta', () => {
    const buf = Buffer.from('PK\u0003\u0004 libro')
    expect(writeExportFile(join(dir, 'catalogo.xlsx'), buf)).toBe(join(dir, 'catalogo.xlsx'))
    expect(writeExportFile(join(dir, 'CATALOGO2.XLSX'), buf)).toBe(join(dir, 'CATALOGO2.XLSX'))
    expect(writeExportFile(join(dir, 'sin-extension'), buf)).toBe(join(dir, 'sin-extension.xlsx'))
    expect(readFileSync(join(dir, 'sin-extension.xlsx'))).toEqual(buf)
    // Con la extensión escrita, el diálogo ya confirmó el reemplazo: se sobrescribe.
    expect(writeExportFile(join(dir, 'catalogo.xlsx'), Buffer.from('nuevo'))).toBe(join(dir, 'catalogo.xlsx'))
    expect(readFileSync(join(dir, 'catalogo.xlsx'), 'utf8')).toBe('nuevo')
  })

  it('no sobrescribe en silencio un archivo existente cuyo nombre se completó con .xlsx', () => {
    writeFileSync(join(dir, 'reporte.xlsx'), 'importante')
    expect(() => writeExportFile(join(dir, 'reporte'), Buffer.from('x'))).toThrow(expect.objectContaining({ code: 'CONFLICT', message: expect.stringContaining('Ya existe') }))
    expect(readFileSync(join(dir, 'reporte.xlsx'), 'utf8')).toBe('importante')
  })

  it('archivo de solo lectura o bloqueado: mensaje claro en lugar de un error genérico', () => {
    const target = join(dir, 'bloqueado.xlsx')
    writeFileSync(target, 'x')
    chmodSync(target, 0o444)
    expect(() => writeExportFile(target, Buffer.from('y'))).toThrow(
      expect.objectContaining({ code: 'CONFLICT', message: expect.stringContaining('abierto en otro programa') })
    )
    // Otros errores (carpeta inexistente) se propagan tal cual.
    expect(() => writeExportFile(join(dir, 'no', 'existe.xlsx'), Buffer.from('y'))).toThrow(/ENOENT/)
  })
})
import ExcelJS from 'exceljs'
import { safeFileName } from '@shared/file-name'
import type { ProductDto } from '@shared/types'
import type { AccessService } from './access.service'
import type { AuditService } from './audit.service'
import type { ServiceContext } from './context'

/** Columnas de la hoja «Productos», en orden. */
export const EXPORT_COLUMNS = [
  { header: 'SKU / Código interno', key: 'sku', width: 20 },
  { header: 'Código de barras principal', key: 'barcode', width: 24 },
  { header: 'Nombre', key: 'name', width: 40 },
  { header: 'Categoría', key: 'category', width: 22 },
  { header: 'Unidad', key: 'unit', width: 14 },
  { header: 'Costo', key: 'cost', width: 14 },
  { header: 'Precio venta', key: 'price', width: 14 },
  { header: 'Stock vigente', key: 'stock', width: 15 },
  { header: 'Stock mínimo', key: 'minStock', width: 15 },
  { header: 'Estado', key: 'status', width: 12 }
] as const

const CURRENCY_FORMAT = '"$"#,##0.00'
const INTEGER_FORMAT = '#,##0'
const DECIMAL_FORMAT = '#,##0.000'

/**
 * Formula Injection (CSV/XLSX injection): un texto que empieza con =, +, -, @, tabulador o retorno de carro
 * puede interpretarse como fórmula al editar la celda en Excel. Se antepone un apóstrofo para que quede
 * como texto literal. Se aplica a toda celda de texto que venga de datos capturados.
 */
export function neutralizeFormula(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
}

/** Existencia en unidad comercial (kg, l, piezas) a partir de la unidad base entera. */
const toCommercial = (base: number, factor: number) => base / factor

export interface CatalogExport {
  suggestedName: string
  buffer: Buffer
  rowCount: number
}

/**
 * Bloque 4A · exportación del catálogo a Excel (.xlsx). El libro se genera solo en el Main Process. El
 * stock exportado es la existencia vigente (DB-004): no cuenta lotes caducados.
 */
export class ProductExportService {
  constructor(
    private readonly ctx: ServiceContext,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    /** Fecha local del negocio (YYYY-MM-DD). */
    private readonly today: () => string
  ) {}

  /** Comprueba el permiso antes de abrir el diálogo de guardado. */
  authorize(actorId: number): void {
    this.access.require(actorId, 'products.view')
  }

  async build(actorId: number): Promise<CatalogExport> {
    this.authorize(actorId)
    const today = this.today()
    const products = this.ctx.repos.products.listAll(today)
    const buffer = await buildCatalogWorkbook(products)
    return { suggestedName: safeFileName(`catalogo-productos-${today}`, '.xlsx', 'catalogo-productos'), buffer, rowCount: products.length }
  }

  logExport(actorId: number, fileName: string, rowCount: number, sizeBytes: number): void {
    const actor = this.access.require(actorId, 'products.view')
    this.audit.log({
      userId: actor.userId,
      action: 'products.exported',
      module: 'products',
      entity: 'products',
      newData: { format: 'xlsx', file: fileName, rows: rowCount, sizeBytes }
    })
  }
}

export async function buildCatalogWorkbook(products: ProductDto[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook()
  workbook.creator = 'POS Desktop'
  const sheet = workbook.addWorksheet('Productos', { views: [{ state: 'frozen', ySplit: 1 }] })
  sheet.columns = EXPORT_COLUMNS.map((c) => ({ header: c.header, key: c.key, width: c.width }))

  const header = sheet.getRow(1)
  header.font = { bold: true }
  header.alignment = { vertical: 'middle' }
  header.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF6' } }
    cell.border = { bottom: { style: 'thin', color: { argb: 'FF9AA8BA' } } }
  })

  for (const p of products) {
    const row = sheet.addRow({
      sku: neutralizeFormula(p.internalCode),
      barcode: neutralizeFormula(p.primaryBarcode ?? ''),
      name: neutralizeFormula(p.name),
      category: neutralizeFormula(p.categoryName ?? ''),
      unit: neutralizeFormula(p.unitName),
      cost: p.purchasePriceRef / 100,
      price: p.salePrice / 100,
      stock: toCommercial(p.stock, p.factor),
      minStock: toCommercial(p.minStock, p.factor),
      status: p.isActive ? 'Activo' : 'Inactivo'
    })
    const qtyFormat = p.factor === 1 ? INTEGER_FORMAT : DECIMAL_FORMAT
    row.getCell('cost').numFmt = CURRENCY_FORMAT
    row.getCell('price').numFmt = CURRENCY_FORMAT
    row.getCell('stock').numFmt = qtyFormat
    row.getCell('minStock').numFmt = qtyFormat
  }

  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: EXPORT_COLUMNS.length } }
  const data = await workbook.xlsx.writeBuffer()
  return Buffer.from(data as ArrayBuffer)
}

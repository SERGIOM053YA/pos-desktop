import ExcelJS from 'exceljs'
import { safeFileName } from '@shared/file-name'
import { reportExportSchema, type ReportView } from '@shared/schemas'
import type { BaseUnit } from '@shared/units'
import type { InventoryReportDto, SaleDetailStatus, SalesDetailDto, SalesReportDto } from '@shared/types'
import { localDateTime } from '../lib/time'
import type { AuditService } from './audit.service'
import { neutralizeFormula } from './product-export.service'
import type { ReportService } from './report.service'

const CURRENCY_FORMAT = '"$"#,##0.00'
const INTEGER_FORMAT = '#,##0'
const DECIMAL_FORMAT = '#,##0.000'
const HEADER_FILL = 'FFE8EEF6'

type CellKind = 'text' | 'money' | 'int' | 'qty'

export interface SheetColumn {
  header: string
  width: number
  kind: CellKind
}

/** Celda de una hoja: texto, número entero, centavos o cantidad en unidad base con su factor. */
export type SheetCell = string | number | null | { qty: number; factor: number }

export interface SheetSpec {
  name: string
  columns: SheetColumn[]
  rows: SheetCell[][]
}

export interface ReportWorkbook {
  view: ReportView
  suggestedName: string
  buffer: Buffer
  rowCount: number
}

const STATUS_LABEL: Record<SaleDetailStatus, string> = {
  completed: 'Completada',
  partially_refunded: 'Devolución parcial',
  refunded: 'Devuelta',
  cancelled: 'Cancelada'
}
const METHOD_LABEL = { cash: 'Efectivo', transfer: 'Transferencia' } as const
const STOCK_LABEL = { ok: 'OK', low: 'Bajo', out: 'Agotado' } as const

/** Unidad comercial en que se expresa una cantidad: pza, kg o l. */
export const commercialUnit = (factor: number, baseUnit: BaseUnit): string => (factor === 1 ? 'pza' : baseUnit === 'g' ? 'kg' : 'l')

const col = (header: string, width: number, kind: CellKind = 'text'): SheetColumn => ({ header, width, kind })

/**
 * Escribe una hoja con formato de tabla: encabezado en negrita con relleno suave, fila inmovilizada,
 * autofiltro, anchos fijos y formato real de moneda/número. Todo texto pasa por `neutralizeFormula`
 * (Formula Injection) y los importes se escriben como número, nunca como texto.
 */
export function addTableSheet(workbook: ExcelJS.Workbook, spec: SheetSpec): void {
  const sheet = workbook.addWorksheet(spec.name, { views: [{ state: 'frozen', ySplit: 1 }] })
  sheet.columns = spec.columns.map((c, i) => ({ header: neutralizeFormula(c.header), key: `c${i}`, width: c.width }))
  const header = sheet.getRow(1)
  header.font = { bold: true }
  header.alignment = { vertical: 'middle' }
  header.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } }
    cell.border = { bottom: { style: 'thin', color: { argb: 'FF9AA8BA' } } }
  })
  for (const values of spec.rows) {
    const row = sheet.addRow([])
    spec.columns.forEach((c, i) => {
      const cell = row.getCell(i + 1)
      const v = values[i] ?? null
      if (v === null) return
      if (typeof v === 'string') {
        cell.value = neutralizeFormula(v)
      } else if (typeof v === 'object') {
        cell.value = v.qty / v.factor
        cell.numFmt = v.factor === 1 ? INTEGER_FORMAT : DECIMAL_FORMAT
      } else if (c.kind === 'money') {
        cell.value = v / 100
        cell.numFmt = CURRENCY_FORMAT
      } else {
        cell.value = v
        cell.numFmt = INTEGER_FORMAT
      }
    })
  }
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: spec.columns.length } }
}

/** Hoja «Parámetros»: filtros con que se generó el libro y totales del periodo (concepto / valor). */
function paramsSheet(pairs: Array<[string, SheetCell, CellKind?]>): SheetSpec {
  return {
    name: 'Parámetros',
    columns: [col('Concepto', 34), col('Valor', 26), col('Importe', 18, 'money')],
    rows: pairs.map(([label, value, kind]) => (kind === 'money' ? [label, null, value] : [label, value, null]))
  }
}

export async function buildWorkbook(sheets: SheetSpec[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook()
  workbook.creator = 'POS Desktop'
  for (const s of sheets) addTableSheet(workbook, s)
  const data = await workbook.xlsx.writeBuffer()
  return Buffer.from(data as ArrayBuffer)
}

const salesParams = (r: { from: string; to: string; userName: string | null; timezone: string }, generated: string): Array<[string, SheetCell, CellKind?]> => [
  ['Periodo', `${r.from} a ${r.to}`],
  ['Cajero', r.userName ?? 'Todos'],
  ['Zona horaria', r.timezone],
  ['Generado', generated]
]

/** Hojas de cada vista. Se arman solo con datos que el Main ya consultó con los permisos del usuario. */
export function summarySheets(r: SalesReportDto, generated: string): SheetSpec[] {
  const t = r.totals
  return [
    {
      name: 'Resumen general',
      columns: [col('Concepto', 30), col('Importe', 18, 'money'), col('Cantidad', 12, 'int')],
      rows: [
        ['Total cobrado', t.gross, t.salesCount],
        ['Descuentos', t.discounts, null],
        ['Devoluciones', t.refunds, null],
        ['Venta neta', t.net, null],
        ['Costo de lo vendido', t.cost, null],
        ['Utilidad', t.profit, null],
        ['Canceladas', t.cancelledTotal, t.cancelledCount],
        ['Merma por devolución', t.wasteCost, null]
      ]
    },
    {
      name: 'Por día',
      columns: [col('Día', 14), col('Ventas', 10, 'int'), col('Total cobrado', 16, 'money'), col('Devoluciones', 16, 'money'), col('Venta neta', 16, 'money'), col('Costo', 16, 'money'), col('Utilidad', 16, 'money')],
      rows: r.byDay.map((d) => [d.day, d.salesCount, d.gross, d.refunds, d.net, d.cost, d.profit])
    },
    {
      name: 'Formas de pago',
      columns: [col('Forma de pago', 18), col('Confirmado', 16, 'money'), col('Pendiente', 16, 'money'), col('Devuelto', 16, 'money')],
      rows: r.byPayment.map((p) => [METHOD_LABEL[p.method], p.confirmed, p.pending, p.refunds])
    },
    paramsSheet(salesParams(r, generated))
  ]
}

export function cashierSheets(r: SalesReportDto, generated: string): SheetSpec[] {
  return [
    {
      name: 'Vendedores',
      columns: [
        col('Cajero', 30),
        col('Tickets', 10, 'int'),
        col('Ventas brutas', 16, 'money'),
        col('Descuentos', 14, 'money'),
        col('Devoluciones', 16, 'money'),
        col('Ventas netas', 16, 'money'),
        col('Ticket promedio', 16, 'money'),
        col('Costo', 16, 'money'),
        col('Utilidad', 16, 'money')
      ],
      rows: r.byCashier.map((c) => [c.userName, c.salesCount, c.gross, c.discounts, c.refunds, c.net, c.averageTicket, c.cost, c.profit])
    },
    paramsSheet(salesParams(r, generated))
  ]
}

export function topProductSheets(r: SalesReportDto, generated: string): SheetSpec[] {
  const partial = r.topProductsTotal > r.topProducts.length
  return [
    {
      name: 'Más vendidos',
      columns: [col('#', 6, 'int'), col('Producto', 40), col('Cantidad', 12, 'qty'), col('Unidad', 8), col('Venta neta', 16, 'money'), col('Costo', 16, 'money'), col('Utilidad', 16, 'money')],
      rows: r.topProducts.map((p, i) => [i + 1, p.productName, { qty: p.qty, factor: p.factor }, commercialUnit(p.factor, p.baseUnit), p.net, p.cost, p.profit])
    },
    // Ronda 3: si la hoja no trae todos los productos del periodo, se dice en Parámetros.
    paramsSheet([
      ...salesParams(r, generated),
      ['Productos en el periodo', r.topProductsTotal],
      ['Productos en la hoja', r.topProducts.length],
      ['Lista completa', partial ? `No: solo los primeros ${r.topProducts.length} por venta neta` : 'Sí']
    ])
  ]
}

export function registerSheets(r: SalesReportDto, generated: string): SheetSpec[] {
  const tz = r.timezone
  return [
    {
      name: 'Cortes de caja',
      columns: [
        col('Caja', 8, 'int'),
        col('Estado', 10),
        col('Apertura', 18),
        col('Cierre', 18),
        col('Abrió', 24),
        col('Cerró', 24),
        col('Fondo inicial', 15, 'money'),
        col('Ventas efectivo', 16, 'money'),
        col('Transferencias', 16, 'money'),
        col('Entradas', 14, 'money'),
        col('Salidas', 14, 'money'),
        col('Devoluciones efectivo', 20, 'money'),
        col('Efectivo esperado', 18, 'money'),
        col('Declarado', 15, 'money'),
        col('Diferencia', 15, 'money'),
        col('Tickets', 10, 'int')
      ],
      rows: r.registers.map((g) => [
        g.id,
        g.status === 'open' ? 'Abierta' : 'Cerrada',
        localDateTime(g.openedAt, tz),
        g.closedAt ? localDateTime(g.closedAt, tz) : null,
        g.openedByName,
        g.closedByName,
        g.openingAmount,
        g.cashSales,
        g.transferSales,
        g.movementsIn,
        g.movementsOut,
        g.cashRefunds,
        g.expectedCash ?? g.expectedCashNow,
        g.countedCash,
        g.difference,
        g.salesCount
      ])
    },
    paramsSheet(salesParams(r, generated))
  ]
}

export function salesDetailSheets(r: SalesDetailDto, generated: string): SheetSpec[] {
  const tz = r.timezone
  const methods = (m: Array<'cash' | 'transfer'>) => m.map((x) => METHOD_LABEL[x]).join(' + ')
  const t = r.totals
  return [
    {
      name: 'Ventas con detalle',
      columns: [
        col('Folio', 12),
        col('Fecha y hora', 18),
        col('Cajero', 24),
        col('Estado', 18),
        col('Forma de pago', 22),
        col('Producto', 36),
        col('Cantidad', 12, 'qty'),
        col('Unidad', 8),
        col('Precio unitario', 16, 'money'),
        col('Descuento', 14, 'money'),
        col('Importe línea', 16, 'money'),
        col('Total ticket', 16, 'money')
      ],
      rows: r.tickets.flatMap((k) =>
        k.lines.map((l) => [
          k.folio ?? `#${k.saleId}`,
          localDateTime(k.completedAt, tz),
          k.userName,
          STATUS_LABEL[k.status],
          methods(k.methods),
          l.productName,
          { qty: l.qty, factor: l.factor },
          commercialUnit(l.factor, l.baseUnit),
          l.unitPrice,
          l.discount,
          l.lineTotal,
          k.total
        ])
      )
    },
    {
      name: 'Tickets',
      columns: [
        col('Folio', 12),
        col('Fecha y hora', 18),
        col('Cajero', 24),
        col('Estado', 18),
        col('Forma de pago', 22),
        col('Efectivo', 14, 'money'),
        col('Transferencia', 14, 'money'),
        col('Subtotal', 14, 'money'),
        col('Descuento', 14, 'money'),
        col('Total', 14, 'money'),
        col('Devuelto', 14, 'money')
      ],
      rows: r.tickets.map((k) => [
        k.folio ?? `#${k.saleId}`,
        localDateTime(k.completedAt, tz),
        k.userName,
        STATUS_LABEL[k.status],
        methods(k.methods),
        k.cashPaid,
        k.transferPaid,
        k.subtotal,
        k.discountTotal,
        k.total,
        k.refunded
      ])
    },
    paramsSheet([
      ...salesParams(r, generated),
      ['Estado', r.status ? STATUS_LABEL[r.status] : 'Todos'],
      ['Tickets vigentes', t.ticketCount],
      ['Subtotal', t.subtotal, 'money'],
      ['Descuentos', t.discounts, 'money'],
      ['Total vigente', t.total, 'money'],
      ['Devuelto', t.refunded, 'money'],
      ['Neto', t.net, 'money'],
      ['Tickets cancelados', t.cancelledCount],
      ['Importe cancelado', t.cancelledTotal, 'money']
    ])
  ]
}

export function inventorySheets(r: InventoryReportDto, generated: string): SheetSpec[] {
  const k = r.kpis
  return [
    {
      name: 'Inventario',
      columns: [
        col('Código', 14),
        col('Producto', 36),
        col('Categoría', 20),
        col('Unidad', 8),
        col('Stock vendible', 14, 'qty'),
        col('Stock mínimo', 14, 'qty'),
        col('Estado', 10),
        col('Precio venta', 14, 'money'),
        col('Valor a costo', 16, 'money'),
        col('Valor a precio venta', 18, 'money'),
        col('Margen estimado', 16, 'money'),
        col(`Por caducar (${r.expiryDays} días)`, 20, 'qty'),
        col('Lotes por caducar', 16, 'int'),
        col('Caducado (merma)', 16, 'qty'),
        col('Lotes caducados', 16, 'int'),
        col('Costo caducado', 16, 'money')
      ],
      rows: r.rows.map((p) => [
        p.internalCode,
        p.productName,
        p.categoryName ?? 'Sin categoría',
        p.unitCode,
        { qty: p.stock, factor: p.factor },
        { qty: p.minStock, factor: p.factor },
        STOCK_LABEL[p.status],
        p.salePrice,
        p.costValue,
        p.saleValue,
        p.margin,
        { qty: p.expiringQty, factor: p.factor },
        p.expiringBatches,
        { qty: p.expiredQty, factor: p.factor },
        p.expiredBatches,
        p.expiredCostValue
      ])
    },
    paramsSheet([
      ['Fecha', r.today],
      ['Estado de stock', r.stockStatus === 'all' ? 'Todos' : r.stockStatus === 'low' ? 'Bajo o agotado' : 'Agotado'],
      ['Ventana de caducidad (días)', r.expiryDays],
      ['Generado', generated],
      ['SKUs activos', k.activeSkus],
      ['Valor a costo', k.costValue, 'money'],
      ['Valor a precio venta', k.saleValue, 'money'],
      ['Margen estimado', k.margin, 'money'],
      ['Productos en stock bajo', k.lowStockCount],
      ['Productos agotados', k.outOfStockCount],
      ['Lotes caducados', k.expiredBatches],
      ['Lotes por caducar', k.expiringBatches],
      ['Costo caducado', k.expiredCostValue, 'money']
    ])
  ]
}

const VIEW_FILE: Record<ReportView, string> = {
  summary: 'resumen-ventas',
  salesDetail: 'ventas-detalle',
  registers: 'cortes-caja',
  inventory: 'inventario',
  cashiers: 'vendedores',
  topProducts: 'mas-vendidos'
}

/**
 * Bloque 4B · exportación unificada de reportes a Excel (.xlsx) en el Main Process. Cada vista vuelve a
 * consultar sus datos con `ReportService`, que aplica permisos (reports.own vs reports.global, inventario)
 * y validación Zod: el Renderer nunca manda filas ni puede ampliar su alcance.
 */
export class ReportExportService {
  constructor(
    private readonly reports: ReportService,
    private readonly audit: AuditService,
    private readonly now: () => Date,
    private readonly timezone: () => string
  ) {}

  async build(actorId: number, input: unknown): Promise<ReportWorkbook> {
    const req = reportExportSchema.parse(input)
    const generated = localDateTime(this.now().toISOString(), this.timezone())
    let sheets: SheetSpec[]
    let stem: string
    if (req.view === 'inventory') {
      const r = this.reports.inventory(actorId, req.filters)
      sheets = inventorySheets(r, generated)
      stem = `${VIEW_FILE.inventory}-${r.today}`
    } else if (req.view === 'salesDetail') {
      const r = this.reports.salesDetail(actorId, req.filters)
      sheets = salesDetailSheets(r, generated)
      stem = `${VIEW_FILE.salesDetail}-${r.from}-a-${r.to}`
    } else {
      // Ronda 2 (ALTO 1): los cortes de caja solo con reports.global, igual que en pantalla.
      if (req.view === 'registers') this.reports.requireGlobal(actorId)
      const r = this.reports.sales(actorId, req.filters)
      const builders = { summary: summarySheets, registers: registerSheets, cashiers: cashierSheets, topProducts: topProductSheets }
      sheets = builders[req.view](r, generated)
      stem = `${VIEW_FILE[req.view]}-${r.from}-a-${r.to}`
    }
    const buffer = await buildWorkbook(sheets)
    return {
      view: req.view,
      suggestedName: safeFileName(stem, '.xlsx', VIEW_FILE[req.view]),
      buffer,
      rowCount: sheets[0]!.rows.length
    }
  }

  logExport(actorId: number, workbook: ReportWorkbook, fileName: string): void {
    this.audit.log({
      userId: actorId,
      action: 'report.exported',
      module: 'reports',
      entity: 'reports',
      newData: { report: workbook.view, format: 'xlsx', file: fileName, rows: workbook.rowCount, bytes: workbook.buffer.length }
    })
  }
}

import type { PermissionKey, RoleKey } from './permissions'
import type { BaseUnit } from './units'

/** Objetos que cruzan el IPC. Importes en centavos; cantidades en unidad base. */

export interface SessionInfo {
  userId: number
  username: string
  fullName: string
  roleKey: RoleKey
  roleName: string
  permissions: PermissionKey[]
  mustChangePassword: boolean
  idleTimeoutMinutes: number
  /** Zona horaria IANA del negocio (settings `app.timezone`), para mostrar fechas (FE-006). */
  timezone: string
}

export interface SetupResult {
  username: string
  /** Se muestra una sola vez; solo se guarda su hash. */
  recoveryCode: string
}

export interface UserDto {
  id: number
  username: string
  fullName: string
  roleKey: RoleKey
  roleName: string
  isActive: boolean
  mustChangePassword: boolean
  lockedUntil: string | null
  lastLoginAt: string | null
  createdAt: string
}

export interface PermissionDto {
  key: PermissionKey
  module: string
  description: string
  superadminOnly: boolean
}

export interface RoleDto {
  id: number
  key: RoleKey
  name: string
  permissions: PermissionKey[]
  editable: boolean
}

export interface UnitDto {
  id: number
  code: string
  name: string
  baseUnit: BaseUnit
  factor: number
}

export interface CategoryDto {
  id: number
  name: string
  isActive: boolean
}

export interface BarcodeDto {
  id: number
  code: string
  type: 'EAN13' | 'UPCA' | 'CODE128' | 'INTERNAL'
  isPrimary: boolean
}

export interface ProductDto {
  id: number
  internalCode: string
  name: string
  description: string | null
  categoryId: number | null
  categoryName: string | null
  unitId: number
  unitCode: string
  unitName: string
  baseUnit: BaseUnit
  factor: number
  purchasePriceRef: number
  wholesalePrice: number | null
  salePrice: number
  minStock: number
  isPerishable: boolean
  isActive: boolean
  /** Suma de qty_available de lotes activos, en unidad base. */
  stock: number
  primaryBarcode: string | null
  /** Bloque 4A: nombre `<uuid>.<ext>` de la imagen (se sirve como pos-media://product/<archivo>); null sin imagen. */
  imagePath: string | null
  createdAt: string
  updatedAt: string
}

/** Bloque 4A: resultado de elegir una imagen. Sin producto (alta en curso) la imagen queda preparada. */
export interface PickedProductImage {
  fileName: string
  product: ProductDetailDto | null
}

/** Bloque 4A: productos activos con existencia vigente menor o igual a la mínima. */
export interface LowStockSummary {
  today: string
  count: number
  items: LowStockDto[]
}

export interface ProductDetailDto extends ProductDto {
  barcodes: BarcodeDto[]
  hasMovements: boolean
}

export interface ProductSearchResult {
  items: ProductDto[]
  total: number
}

export interface BatchDto {
  id: number
  productId: number
  lotNumber: string | null
  qtyReceived: number
  qtyAvailable: number
  unitCost: number
  receivedAt: string
  expiresAt: string | null
  status: 'active' | 'depleted' | 'written_off'
  isExpired: boolean
}

export interface ReceiptResult {
  receiptId: number
  folio: string
  batchIds: number[]
}

export interface ReceiptDto {
  id: number
  folio: string
  supplierName: string | null
  notes: string | null
  userName: string
  receivedAt: string
  itemCount: number
}

export interface MovementDto {
  id: number
  productId: number
  productName: string
  batchId: number | null
  lotNumber: string | null
  type: 'receipt' | 'sale' | 'cancel' | 'refund' | 'adjust_in' | 'adjust_out' | 'waste'
  qtyDelta: number
  reason: string | null
  refTable: string | null
  refId: number | null
  userName: string
  createdAt: string
  factor: number
  baseUnit: BaseUnit
}

export interface AlertBatchDto {
  batchId: number
  productId: number
  productName: string
  lotNumber: string | null
  qtyAvailable: number
  expiresAt: string | null
  factor: number
  baseUnit: BaseUnit
  daysToExpire: number | null
}

export interface LowStockDto {
  productId: number
  productName: string
  internalCode: string
  stock: number
  minStock: number
  factor: number
  baseUnit: BaseUnit
}

export interface InventoryAlerts {
  today: string
  expiryAlertDays: number
  lowStock: LowStockDto[]
  expiringSoon: AlertBatchDto[]
  expired: AlertBatchDto[]
  depleted: AlertBatchDto[]
}

// ---------------------------------------------------------------------------
// Ventas, pagos y caja (Sprint 2)

export type SaleStatus = 'held' | 'completed' | 'cancelled' | 'partially_refunded' | 'refunded'
export type PriceType = 'retail' | 'wholesale'
export type PaymentStatus = 'confirmed' | 'pending' | 'rejected'

export interface SaleLineDto {
  id: number
  productId: number
  productName: string
  qty: number
  factor: number
  baseUnit: BaseUnit
  unitPrice: number
  priceType: PriceType
  /** Descuento total de la línea (propio + parte del descuento de venta). */
  discountAmount: number
  lineTotal: number
  qtyRefunded: number
  /** Importe ya devuelto de la línea (suma de refund_items.amount). */
  refundedAmount: number
}

export interface PaymentDto {
  id: number
  saleId: number
  saleFolio: string | null
  method: 'cash' | 'transfer'
  amount: number
  receivedAmount: number | null
  changeAmount: number | null
  bankReference: string | null
  transferAt: string | null
  status: PaymentStatus
  registeredByName: string
  verifiedByName: string | null
  verifiedAt: string | null
  createdAt: string
}

export interface SaleSummaryDto {
  id: number
  folio: string | null
  status: SaleStatus
  cashRegisterId: number
  userId: number
  userName: string
  subtotal: number
  discountTotal: number
  total: number
  /** Suma de pagos no rechazados (confirmados + pendientes). */
  paid: number
  /** Suma de pagos confirmados. */
  collected: number
  /** Total − pagos no rechazados. Mayor que cero tras una transferencia rechazada. */
  balanceDue: number
  hasPendingTransfer: boolean
  itemCount: number
  createdAt: string
  completedAt: string | null
}

export interface SaleDto extends SaleSummaryDto {
  authorizedByName: string | null
  lines: SaleLineDto[]
  payments: PaymentDto[]
  cancelledAt: string | null
  cancelledByName: string | null
  cancelReason: string | null
  /** Suma de devoluciones registradas. */
  refundedTotal: number
  refunds: RefundDto[]
}

// ---------------------------------------------------------------------------
// Cancelaciones y devoluciones (Sprint 3, RF-015)

export interface RefundItemDto {
  saleDetailId: number
  productName: string
  qty: number
  factor: number
  baseUnit: BaseUnit
  amount: number
  /** true = regresó al lote de origen; false = merma. */
  restock: boolean
}

export interface RefundDto {
  id: number
  saleId: number
  saleFolio: string | null
  cashRegisterId: number
  method: 'cash' | 'transfer'
  total: number
  reason: string
  userName: string
  authorizedByName: string | null
  createdAt: string
  items: RefundItemDto[]
}

export interface RefundResult {
  refund: RefundDto
  sale: SaleDto
}

/** Línea de un carrito apartado, lista para volver al punto de venta. */
export interface HeldLineDto {
  productId: number
  productName: string
  qty: number
  factor: number
  baseUnit: BaseUnit
  priceType: PriceType
  discountAmount: number
}

export interface HeldSaleDto {
  id: number
  userName: string
  createdAt: string
  total: number
  itemCount: number
  saleDiscount: number
  lines: HeldLineDto[]
}

export interface CompleteSaleResult {
  sale: SaleDto
  /** Cambio a entregar en efectivo. */
  change: number
  /**
   * Bloque 4A: productos de esta venta que quedaron con existencia vigente igual o por debajo del mínimo.
   * Vacío si el usuario no puede consultar existencias (products.view / inventory.view).
   */
  lowStock?: LowStockDto[]
}

export interface CashRegisterDto {
  id: number
  status: 'open' | 'closed'
  openedById: number
  openedByName: string
  openedAt: string
  openingAmount: number
  openingNotes: string | null
  closedByName: string | null
  closedAt: string | null
  expectedCash: number | null
  countedCash: number | null
  difference: number | null
  confirmedTransfers: number | null
  totalSales: number | null
  closingNotes: string | null
}

export interface CashMovementDto {
  id: number
  cashRegisterId: number
  type: 'in' | 'out'
  amount: number
  reason: string
  userName: string
  createdAt: string
}

export interface CashSummaryDto {
  register: CashRegisterDto
  /** Efectivo cobrado: recibido menos cambio, de ventas vigentes. */
  cashSales: number
  movementsIn: number
  movementsOut: number
  cashRefunds: number
  /** Fondo + efectivo cobrado + entradas − salidas − devoluciones en efectivo (RF-011). */
  expectedCash: number
  confirmedTransfers: number
  pendingTransfers: number
  pendingTransferCount: number
  salesCount: number
  salesTotal: number
  heldCount: number
  balanceDueCount: number
  /** Motivos que impiden cerrar la caja (RN-022). Vacío = se puede cerrar. */
  blockers: string[]
  movements: CashMovementDto[]
}

export interface TicketLine {
  name: string
  qtyText: string
  unitPriceText: string
  priceType: PriceType
  discount: number
  total: number
}

/** Bloque 4A: tamaño de papel del ticket. */
export type TicketPaperSize = '58mm' | '80mm' | 'letter'

export interface TicketData {
  /** Compatibilidad: ancho del rollo (Carta usa 80 aquí; el formato real lo da `paperSize`). */
  widthMm: 58 | 80
  /** Bloque 4A. Ausente en datos anteriores: se deduce de `widthMm`. */
  paperSize?: TicketPaperSize
  business: { name: string; address: string; phone: string; taxId: string; footer: string }
  folio: string
  dateText: string
  cashier: string
  lines: TicketLine[]
  subtotal: number
  discountTotal: number
  total: number
  payments: Array<{ label: string; amount: number; detail: string | null }>
  cashReceived: number | null
  change: number
  balanceDue: number
  isReprint: boolean
  status: SaleStatus
}

export interface PrinterDto {
  name: string
  displayName: string
}
// ---------------------------------------------------------------------------
// Respaldos (Sprint 3, RF-014)

export type BackupTrigger = 'manual' | 'on_exit' | 'pre_restore' | 'cash_close'

/** Bloque 4C: estado de la copia cifrada en la nube. null = solo local. */
export type BackupCloudStatus = 'pending' | 'uploaded' | 'error'

export interface BackupDto {
  id: number
  fileName: string
  filePath: string
  trigger: BackupTrigger
  sizeBytes: number
  sha256: string
  schemaVersion: string
  integrityOk: boolean
  userName: string | null
  createdAt: string
  /** false si la retención ya borró el archivo o alguien lo movió. */
  exists: boolean
  /** Bloque 4C: estado en la nube (WebDAV). Ausente o null = solo local. */
  cloudStatus?: BackupCloudStatus | null
  cloudUploadedAt?: string | null
  cloudError?: string | null
}

/** Revisión de un archivo de respaldo antes de restaurarlo. */
export interface BackupInspection {
  filePath: string
  fileName: string
  sizeBytes: number
  sha256: string
  schemaVersion: string
  currentSchemaVersion: string
  integrityOk: boolean
  integrity: string[]
  isPosDatabase: boolean
  /** Coincide con el hash registrado al crearlo (null si el archivo no está en el historial). */
  hashMatches: boolean | null
  /** Ventas confirmadas y última fecha de venta, para que el usuario reconozca el respaldo. */
  salesCount: number | null
  lastSaleAt: string | null
  restorable: boolean
  problems: string[]
}

export interface BackupStatus {
  directory: string
  retention: number
  lastBackup: BackupDto | null
}

export interface RestoreResult {
  preRestore: BackupDto
  restartRequired: true
}

// ---------------------------------------------------------------------------
// Reportes y auditoría (Sprint 3, RF-012, RF-013)

/** Cifras de un grupo (día, cajero, producto). Importes en centavos. */
export interface ReportFigures {
  salesCount: number
  /** Total cobrado de ventas vigentes (sin canceladas), ya con descuentos. */
  gross: number
  discounts: number
  /** Devoluciones registradas en el periodo. */
  refunds: number
  /** gross − refunds. */
  net: number
  /** Costo real de lotes consumidos − costo de lo que regresó a inventario. */
  cost: number
  /** net − cost. */
  profit: number
}

export interface ReportDayRow extends ReportFigures {
  day: string
}

export interface ReportCashierRow extends ReportFigures {
  userId: number
  userName: string
  /** Bloque 4B · ticket promedio = cobrado (gross) ÷ tickets, en centavos con redondeo half-up (BigInt). 0 sin tickets. */
  averageTicket: number
}

export interface ReportProductRow {
  productId: number
  productName: string
  factor: number
  baseUnit: BaseUnit
  /** Cantidad vendida neta (vendida − devuelta), en unidad base. */
  qty: number
  net: number
  cost: number
  profit: number
}

export interface ReportPaymentRow {
  method: 'cash' | 'transfer'
  confirmed: number
  pending: number
  refunds: number
}

export interface ReportRegisterRow {
  id: number
  openedAt: string
  closedAt: string | null
  openedByName: string
  closedByName: string | null
  expectedCash: number | null
  countedCash: number | null
  difference: number | null
  totalSales: number | null
  /** Bloque 4B · detalle del corte (centavos). */
  status: 'open' | 'closed'
  openingAmount: number
  /** Efectivo cobrado (pagos en efectivo confirmados de ventas vigentes). */
  cashSales: number
  /** Transferencias confirmadas de ventas vigentes. */
  transferSales: number
  movementsIn: number
  movementsOut: number
  cashRefunds: number
  salesCount: number
  /** Fondo + efectivo cobrado + entradas − salidas − devoluciones en efectivo, calculado ahora (también en cajas abiertas). */
  expectedCashNow: number
}

export interface SalesReportDto {
  from: string
  to: string
  timezone: string
  /** null = todos los cajeros. */
  userId: number | null
  userName: string | null
  totals: ReportFigures & { cancelledCount: number; cancelledTotal: number; wasteCost: number }
  byDay: ReportDayRow[]
  byCashier: ReportCashierRow[]
  topProducts: ReportProductRow[]
  /** Bloque 4B: cuántos productos tuvo el periodo antes de recortar a `topProducts` (para avisar si la tabla no está completa). */
  topProductsTotal: number
  byPayment: ReportPaymentRow[]
  /** Solo con reports.global (Bloque 4B, ronda 2): con reports.own siempre vacío. */
  registers: ReportRegisterRow[]
}

/** Bloque 4B · línea de un ticket en «Ventas con detalle». Importes en centavos. */
export interface SalesDetailLine {
  saleDetailId: number
  productId: number
  productName: string
  factor: number
  baseUnit: BaseUnit
  /** Cantidad en unidad base. */
  qty: number
  /** Precio por unidad comercial. */
  unitPrice: number
  /** Descuento prorrateado a la línea (sale_details.discount_amount). */
  discount: number
  lineTotal: number
}

export type SaleDetailStatus = 'completed' | 'partially_refunded' | 'refunded' | 'cancelled'

export interface SalesDetailTicket {
  saleId: number
  folio: string | null
  completedAt: string
  userId: number
  userName: string
  status: SaleDetailStatus
  /** Métodos de pago no rechazados, sin repetir (cash, transfer). */
  methods: Array<'cash' | 'transfer'>
  cashPaid: number
  transferPaid: number
  subtotal: number
  discountTotal: number
  total: number
  /** Devuelto de este ticket (todas las devoluciones registradas hasta hoy). */
  refunded: number
  lines: SalesDetailLine[]
}

export interface SalesDetailTotals {
  /** Tickets vigentes (sin cancelados). */
  ticketCount: number
  lineCount: number
  subtotal: number
  discounts: number
  /** Suma de totales de tickets vigentes. */
  total: number
  refunded: number
  /** total − refunded. */
  net: number
  cancelledCount: number
  cancelledTotal: number
}

export interface SalesDetailDto {
  from: string
  to: string
  timezone: string
  userId: number | null
  userName: string | null
  status: SaleDetailStatus | null
  tickets: SalesDetailTicket[]
  totals: SalesDetailTotals
}

export type InventoryStockStatus = 'ok' | 'low' | 'out'

/** Bloque 4B · fila del reporte de inventario. Cantidades en unidad base; importes en centavos. */
export interface InventoryReportRow {
  productId: number
  internalCode: string
  productName: string
  categoryId: number | null
  categoryName: string | null
  unitCode: string
  factor: number
  baseUnit: BaseUnit
  /** Existencia vendible: lotes activos no caducados (DB-004). */
  stock: number
  minStock: number
  status: InventoryStockStatus
  salePrice: number
  /** Σ qty_available × unit_cost ÷ factor de los lotes vigentes, redondeado una vez por producto. */
  costValue: number
  /** stock × precio de venta ÷ factor. */
  saleValue: number
  /** saleValue − costValue. */
  margin: number
  /** Unidades en lotes vigentes que caducan entre hoy y hoy + N días. */
  expiringQty: number
  expiringBatches: number
  /** Unidades en lotes ya caducados pendientes de merma: nunca se suman al stock vendible. */
  expiredQty: number
  expiredBatches: number
  expiredCostValue: number
}

export interface InventoryReportDto {
  today: string
  expiryDays: number
  categoryId: number | null
  stockStatus: 'all' | 'low' | 'out'
  rows: InventoryReportRow[]
  kpis: {
    activeSkus: number
    costValue: number
    saleValue: number
    margin: number
    lowStockCount: number
    outOfStockCount: number
    expiredBatches: number
    expiringBatches: number
    expiredCostValue: number
  }
}

export interface AuditEntryDto {
  id: number
  createdAt: string
  userId: number | null
  userName: string | null
  authorizedByName: string | null
  action: string
  module: string
  entity: string
  entityId: number | null
  oldData: unknown
  newData: unknown
  reason: string | null
}

export interface AuditPage {
  items: AuditEntryDto[]
  total: number
}

export interface AuditFilterOptions {
  users: Array<{ id: number; name: string }>
  modules: string[]
}

// ---------------------------------------------------------------------------
// Bloque 4C: respaldo cifrado en la nube (WebDAV)

/** Configuración visible de la nube. Nunca incluye la contraseña ni la frase de cifrado. */
export interface CloudBackupStatus {
  /** El sistema puede cifrar credenciales (safeStorage / DPAPI). Sin esto no se guarda nada. */
  secureStorageAvailable: boolean
  configured: boolean
  /** URL base WebDAV (sin credenciales). */
  url: string | null
  username: string | null
  hasPassword: boolean
  hasPassphrase: boolean
  autoUpload: boolean
  /** Respaldos a conservar en la nube; 0 = no borrar nada remoto. */
  remoteRetention: number
  /** Permite servidores en la red local (IP privada). Por omisión no. */
  allowPrivateNetwork: boolean
  /** Hay una subida en curso. */
  uploading: boolean
  lastUpload: { at: string; ok: boolean; message: string } | null
}

export interface CloudTestResult {
  ok: true
  remoteFolder: string
  message: string
}

export interface CloudUploadResult {
  backup: BackupDto
  remotePath: string
  encryptedBytes: number
  /** Respaldos antiguos borrados en la nube por la retención. */
  pruned: string[]
}

export interface CloudRemoteFile {
  name: string
  sizeBytes: number | null
  modifiedAt: string | null
}

export interface CloudDownloadResult {
  /** Archivo .sqlite descifrado y aprobado para verificar/restaurar con backups:inspect / backups:restore. */
  filePath: string
  fileName: string
}

// ---------------------------------------------------------------------------
// Bloque 4C: licenciamiento Ed25519

export type LicenseType = 'trial' | 'owner_permanent' | 'monthly' | 'annual'

/**
 * - active: vigente.
 * - grace: venció hace menos de 5 días (solo mensual/anual): todo funciona con aviso.
 * - read_only: venció la prueba o pasó la gracia: solo consulta, reportes y respaldos.
 * - clock_tampered: la fecha del equipo retrocedió más de 1 hora: solo lectura hasta corregirla.
 */
export type LicenseState = 'active' | 'grace' | 'read_only' | 'clock_tampered'

export interface LicenseStatus {
  type: LicenseType
  state: LicenseState
  /** Escrituras operativas permitidas (ventas, caja, catálogo, inventario, usuarios). */
  writable: boolean
  machineId: string
  customer: string | null
  licenseId: string | null
  issuedAt: string | null
  /** null = sin vencimiento (Permanente). */
  expiresAt: string | null
  /** Fin del periodo de gracia (solo mensual/anual). */
  graceEndsAt: string | null
  /** Días completos restantes hasta el vencimiento (o hasta el fin de la gracia, si ya venció). null = permanente. */
  daysLeft: number | null
  /** Mostrar aviso preventivo (≤ 7 días, gracia, solo lectura o reloj alterado). */
  warning: boolean
  message: string
}

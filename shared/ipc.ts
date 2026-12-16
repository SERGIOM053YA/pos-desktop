import type { AppSettings } from './settings'
import type { Result } from './result'
import type { AdjustmentInput, StockReceiptInput } from './schemas/inventory.schema'
import type { CashMovementInput, CloseRegisterInput, OpenRegisterInput } from './schemas/cash.schema'
import type { CollectBalanceInput, CompleteSaleInput, HoldSaleInput, VerifyTransferInput } from './schemas/sale.schema'
import type { CancelSaleInput, RefundSaleInput } from './schemas/refund.schema'
import type { BackupSourceInput, RestoreBackupInput } from './schemas/backup.schema'
import type { CloudConfigInput, CloudDownloadInput, CloudUploadInput } from './schemas/cloud.schema'
import type { ActivateLicenseInput } from './schemas/license.schema'
import type { AuditQueryInput, InventoryReportInput, ReportExportInput, SalesDetailInput, SalesReportInput, SaveCsvInput } from './schemas/report.schema'
import type { ProductCreateInput, ProductSearchInput, ProductUpdateInput } from './schemas/product.schema'
import type { ChangePasswordInput, LoginInput, RecoverInput, SetupInput } from './schemas/auth.schema'
import type { CreateUserInput, SetRolePermissionsInput, UpdateUserInput } from './schemas/user.schema'
import type {
  AuditFilterOptions,
  AuditPage,
  SalesReportDto,
  SalesDetailDto,
  InventoryReportDto,
  BackupDto,
  BackupInspection,
  BackupStatus,
  CloudBackupStatus,
  CloudDownloadResult,
  CloudRemoteFile,
  CloudTestResult,
  CloudUploadResult,
  LicenseStatus,
  RestoreResult,
  BatchDto,
  CashMovementDto,
  CashRegisterDto,
  CashSummaryDto,
  CompleteSaleResult,
  HeldSaleDto,
  PaymentDto,
  PrinterDto,
  RefundDto,
  RefundResult,
  SaleDto,
  SaleSummaryDto,
  TicketData,
  CategoryDto,
  InventoryAlerts,
  LowStockSummary,
  PickedProductImage,
  MovementDto,
  PermissionDto,
  ProductDetailDto,
  ProductDto,
  ProductSearchResult,
  ReceiptDto,
  ReceiptResult,
  RoleDto,
  SessionInfo,
  SetupResult,
  UnitDto,
  UserDto
} from './types'

/**
 * Lista blanca de canales IPC. El Preload solo expone estas funciones con nombre;
 * el Renderer nunca recibe `ipcRenderer` ni envía identidad (la sesión vive en Main).
 */
export const IPC = {
  setup: { status: 'setup:status', create: 'setup:create' },
  auth: {
    login: 'auth:login',
    logout: 'auth:logout',
    session: 'auth:session',
    ping: 'auth:ping',
    changePassword: 'auth:change-password',
    recover: 'auth:recover'
  },
  users: {
    list: 'users:list',
    create: 'users:create',
    update: 'users:update',
    setActive: 'users:set-active',
    resetPassword: 'users:reset-password',
    unlock: 'users:unlock'
  },
  roles: { list: 'roles:list', permissions: 'roles:permissions', setPermissions: 'roles:set-permissions' },
  catalog: {
    units: 'catalog:units',
    categories: 'catalog:categories',
    createCategory: 'catalog:create-category',
    updateCategory: 'catalog:update-category'
  },
  products: {
    search: 'products:search',
    get: 'products:get',
    findByCode: 'products:find-by-code',
    create: 'products:create',
    update: 'products:update',
    setActive: 'products:set-active',
    addBarcode: 'products:add-barcode',
    generateBarcode: 'products:generate-barcode',
    removeBarcode: 'products:remove-barcode',
    setPrimaryBarcode: 'products:set-primary-barcode',
    // Bloque 4A: nombres de canal tal como los define la especificación del bloque.
    pickImage: 'products:pickImage',
    removeImage: 'products:removeImage',
    discardImage: 'products:discardImage',
    exportExcel: 'products:exportExcel'
  },
  inventory: {
    batches: 'inventory:batches',
    receive: 'inventory:receive',
    adjust: 'inventory:adjust',
    alerts: 'inventory:alerts',
    movements: 'inventory:movements',
    receipts: 'inventory:receipts',
    lowStock: 'inventory:lowStock'
  },
  settings: { get: 'settings:get', update: 'settings:update' },
  cash: {
    current: 'cash:current',
    open: 'cash:open',
    movement: 'cash:movement',
    summary: 'cash:summary',
    close: 'cash:close',
    list: 'cash:list'
  },
  sales: {
    complete: 'sales:complete',
    hold: 'sales:hold',
    held: 'sales:held',
    discardHeld: 'sales:discard-held',
    get: 'sales:get',
    list: 'sales:list',
    collectBalance: 'sales:collect-balance',
    findByFolio: 'sales:find-by-folio',
    cancel: 'sales:cancel',
    refund: 'sales:refund',
    refunds: 'sales:refunds'
  },
  payments: { pending: 'payments:pending', verify: 'payments:verify' },
  tickets: { preview: 'tickets:preview', print: 'tickets:print', printers: 'tickets:printers' },
  backups: {
    status: 'backups:status',
    list: 'backups:list',
    create: 'backups:create',
    inspect: 'backups:inspect',
    pickFile: 'backups:pick-file',
    restore: 'backups:restore'
  },
  reports: {
    sales: 'reports:sales',
    saveCsv: 'reports:save-csv',
    salesDetail: 'reports:salesDetail',
    inventory: 'reports:inventory',
    exportExcel: 'reports:exportExcel'
  },
  audit: { list: 'audit:list', filters: 'audit:filters' },
  // Bloque 4C: respaldo cifrado en la nube (WebDAV) y licencia Ed25519.
  cloud: {
    status: 'cloud:status',
    configure: 'cloud:configure',
    clear: 'cloud:clear',
    test: 'cloud:test',
    upload: 'cloud:upload',
    listRemote: 'cloud:list-remote',
    download: 'cloud:download'
  },
  license: { status: 'license:status', activate: 'license:activate' }
} as const

/** Todos los canales IPC (cadena literal). */
export type IpcChannel = { [G in keyof typeof IPC]: (typeof IPC)[G][keyof (typeof IPC)[G]] }[keyof typeof IPC]

type R<T> = Promise<Result<T>>

export interface PosApi {
  setup: {
    status(): R<{ required: boolean }>
    create(input: SetupInput): R<SetupResult>
  }
  auth: {
    login(input: LoginInput): R<SessionInfo>
    logout(): R<null>
    session(): R<SessionInfo | null>
    ping(): R<null>
    changePassword(input: ChangePasswordInput): R<SessionInfo>
    recover(input: RecoverInput): R<SetupResult>
  }
  users: {
    list(): R<UserDto[]>
    create(input: CreateUserInput): R<UserDto>
    update(input: UpdateUserInput): R<UserDto>
    setActive(input: { userId: number; active: boolean }): R<UserDto>
    resetPassword(input: { userId: number; temporaryPassword: string }): R<UserDto>
    unlock(input: { userId: number }): R<UserDto>
  }
  roles: {
    list(): R<RoleDto[]>
    permissions(): R<PermissionDto[]>
    setPermissions(input: SetRolePermissionsInput): R<RoleDto>
  }
  catalog: {
    units(): R<UnitDto[]>
    categories(input?: { includeInactive?: boolean }): R<CategoryDto[]>
    createCategory(input: { name: string }): R<CategoryDto>
    updateCategory(input: { categoryId: number; name?: string; active?: boolean }): R<CategoryDto>
  }
  products: {
    search(input: ProductSearchInput): R<ProductSearchResult>
    get(input: { productId: number }): R<ProductDetailDto>
    findByCode(input: { code: string }): R<ProductDto | null>
    create(input: ProductCreateInput): R<ProductDetailDto>
    update(input: ProductUpdateInput): R<ProductDetailDto>
    setActive(input: { productId: number; active: boolean }): R<ProductDetailDto>
    addBarcode(input: { productId: number; code: string; type: 'EAN13' | 'UPCA' | 'CODE128' | 'INTERNAL' }): R<ProductDetailDto>
    generateBarcode(input: { productId: number }): R<ProductDetailDto>
    removeBarcode(input: { barcodeId: number }): R<ProductDetailDto>
    setPrimaryBarcode(input: { barcodeId: number }): R<ProductDetailDto>
    /** Diálogo nativo en Main; con productId asigna la imagen, sin él la prepara para el alta. null si se canceló. */
    pickImage(input?: { productId?: number | null }): R<PickedProductImage | null>
    removeImage(input: { productId: number }): R<ProductDetailDto>
    /** Descarta una imagen preparada para un alta que no se registró. */
    discardImage(input: { fileName: string }): R<null>
    /** Genera el .xlsx en Main y abre «Guardar como»; devuelve la ruta o null si se canceló. */
    exportExcel(): R<string | null>
  }
  inventory: {
    batches(input: { productId: number; includeClosed?: boolean }): R<BatchDto[]>
    receive(input: StockReceiptInput): R<ReceiptResult>
    adjust(input: AdjustmentInput): R<BatchDto>
    alerts(): R<InventoryAlerts>
    movements(input: { productId?: number | null; limit?: number; offset?: number }): R<MovementDto[]>
    receipts(input?: { limit?: number; offset?: number }): R<ReceiptDto[]>
    lowStock(): R<LowStockSummary>
  }
  settings: {
    get(): R<AppSettings>
    update(input: Partial<AppSettings>): R<AppSettings>
  }
  cash: {
    current(): R<CashRegisterDto | null>
    open(input: OpenRegisterInput): R<CashRegisterDto>
    movement(input: CashMovementInput): R<CashMovementDto>
    summary(input?: { cashRegisterId: number }): R<CashSummaryDto | null>
    close(input: CloseRegisterInput): R<CashSummaryDto>
    list(input?: { limit?: number; offset?: number }): R<CashRegisterDto[]>
  }
  sales: {
    complete(input: CompleteSaleInput): R<CompleteSaleResult>
    hold(input: HoldSaleInput): R<HeldSaleDto>
    held(): R<HeldSaleDto[]>
    discardHeld(input: { saleId: number; reason?: string }): R<null>
    get(input: { saleId: number }): R<SaleDto>
    list(input?: { cashRegisterId?: number | null; limit?: number; offset?: number }): R<SaleSummaryDto[]>
    collectBalance(input: CollectBalanceInput): R<CompleteSaleResult>
    findByFolio(input: { folio: string }): R<SaleDto>
    cancel(input: CancelSaleInput): R<SaleDto>
    refund(input: RefundSaleInput): R<RefundResult>
    refunds(input?: { cashRegisterId?: number | null }): R<RefundDto[]>
  }
  payments: {
    pending(): R<PaymentDto[]>
    verify(input: VerifyTransferInput): R<PaymentDto>
  }
  tickets: {
    preview(input: { saleId: number }): R<{ ticket: TicketData; html: string }>
    print(input: { saleId: number; reprint?: boolean }): R<null>
    printers(): R<PrinterDto[]>
  }
  backups: {
    status(): R<BackupStatus>
    list(): R<BackupDto[]>
    create(): R<BackupDto>
    inspect(input: BackupSourceInput): R<BackupInspection>
    pickFile(): R<string | null>
    restore(input: RestoreBackupInput): R<RestoreResult>
  }
  reports: {
    sales(input: SalesReportInput): R<SalesReportDto>
    /** Abre «Guardar como»; devuelve la ruta guardada o null si se canceló. */
    saveCsv(input: SaveCsvInput): R<string | null>
    /** Bloque 4B · tickets con líneas y pagos del periodo. */
    salesDetail(input: SalesDetailInput): R<SalesDetailDto>
    /** Bloque 4B · inventario valorizado (requiere inventory.view o reports.global). */
    inventory(input?: InventoryReportInput): R<InventoryReportDto>
    /** Bloque 4B · genera el .xlsx en Main y abre «Guardar como»; devuelve la ruta o null si se canceló. */
    exportExcel(input: ReportExportInput): R<string | null>
  }
  audit: {
    list(input?: AuditQueryInput): R<AuditPage>
    filters(): R<AuditFilterOptions>
  }
  cloud: {
    status(): R<CloudBackupStatus>
    configure(input: CloudConfigInput): R<CloudBackupStatus>
    clear(): R<CloudBackupStatus>
    test(): R<CloudTestResult>
    /** Sin backupId crea un respaldo manual y lo sube. */
    upload(input?: CloudUploadInput): R<CloudUploadResult>
    listRemote(): R<CloudRemoteFile[]>
    /** Descarga, descifra y aprueba el archivo para verificar/restaurar con backups:inspect/restore. */
    download(input: CloudDownloadInput): R<CloudDownloadResult>
  }
  license: {
    status(): R<LicenseStatus>
    activate(input: ActivateLicenseInput): R<LicenseStatus>
  }
}
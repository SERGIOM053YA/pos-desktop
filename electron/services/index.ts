import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseHandle } from '../database/connection'
import type { Clock } from '../lib/time'
import { AccessService } from './access.service'
import { AuditService } from './audit.service'
import { AuditViewService } from './audit-view.service'
import { AuthService } from './auth.service'
import { BackupService, type BackupEnvironment } from './backup.service'
import { CashService } from './cash.service'
import { CatalogService } from './catalog.service'
import { createContext, type ServiceContext } from './context'
import { InventoryService } from './inventory.service'
import type { PasswordHasher } from './password'
import { PaymentService } from './payment.service'
import { PricingService } from './pricing.service'
import { ProductExportService } from './product-export.service'
import { ProductImageStore } from './product-image.service'
import { ProductService } from './product.service'
import { RefundService } from './refund.service'
import { ReportExportService } from './report-export.service'
import { ReportService } from './report.service'
import { SalesService } from './sales.service'
import { SettingsService } from './settings.service'
import { TicketService } from './ticket.service'
import { UserService } from './user.service'

export interface Services {
  ctx: ServiceContext
  access: AccessService
  audit: AuditService
  settings: SettingsService
  auth: AuthService
  users: UserService
  catalog: CatalogService
  products: ProductService
  productExport: ProductExportService
  inventory: InventoryService
  pricing: PricingService
  cash: CashService
  payments: PaymentService
  sales: SalesService
  refunds: RefundService
  tickets: TicketService
  backups: BackupService
  reports: ReportService
  reportExport: ReportExportService
  auditView: AuditViewService
}

/** Sin entorno (pruebas): base en memoria y respaldos en Documentos\POS Desktop\Respaldos del usuario. */
const defaultBackupEnv = (): BackupEnvironment => ({
  dbFile: null,
  defaultDirectory: join(homedir(), 'Documents', 'POS Desktop', 'Respaldos')
})

/** Composición de servicios: un solo lugar donde se conectan las dependencias. */
export function createServices(
  handle: DatabaseHandle,
  clock: Clock,
  hasher: PasswordHasher,
  backupEnv: BackupEnvironment = defaultBackupEnv(),
  /** Bloque 4A: carpeta de imágenes de producto (<userData>/product-images). Sin ella no hay imágenes. */
  mediaEnv: { productImagesDir: string } | null = null
): Services {
  const ctx = createContext(handle, clock, hasher)
  const access = new AccessService(ctx)
  const audit = new AuditService(ctx)
  const settings = new SettingsService(ctx, access, audit)
  const auth = new AuthService(ctx, access, audit, settings)
  const inventory = new InventoryService(ctx, access, audit, settings)
  const today = () => inventory.today()
  const pricing = new PricingService(ctx, settings, today)
  const cash = new CashService(ctx, access, audit)
  const payments = new PaymentService(ctx, access, audit)
  const sales = new SalesService(ctx, access, audit, auth, pricing, payments, cash, inventory)
  const refunds = new RefundService(ctx, access, audit, auth, cash, inventory, sales)
  const reports = new ReportService(ctx, access, settings, ctx.repos.reports)
  return {
    ctx,
    access,
    audit,
    settings,
    auth,
    users: new UserService(ctx, access, audit),
    catalog: new CatalogService(ctx, access, audit),
    products: new ProductService(ctx, access, audit, today, mediaEnv ? new ProductImageStore(mediaEnv.productImagesDir) : undefined),
    productExport: new ProductExportService(ctx, access, audit, today),
    inventory,
    pricing,
    cash,
    payments,
    sales,
    refunds,
    tickets: new TicketService(access, audit, settings, sales),
    backups: new BackupService(ctx, access, audit, settings, backupEnv),
    reports,
    reportExport: new ReportExportService(reports, audit, () => ctx.clock.now(), () => settings.get('app.timezone')),
    auditView: new AuditViewService(access, audit, settings, ctx.repos.auditQuery)
  }
}

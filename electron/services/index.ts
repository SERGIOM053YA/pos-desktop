import { homedir, tmpdir } from 'node:os'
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
import { CloudBackupService, type CloudEnvironment } from './cloud-backup.service'
import { CloudConfigStore } from './cloud-config'
import { createContext, type ServiceContext } from './context'
import { InventoryService } from './inventory.service'
import { LicenseService, type LicenseEnvironment } from './license.service'
import { LICENSE_PUBLIC_KEY_PEM } from './license-public-key'
import { formatMachineId } from './machine-id'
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
  /** Bloque 4C */
  license: LicenseService
  cloud: CloudBackupService
}

/** Bloque 4C: entorno de licencia y nube. En Electron lo arma main.ts; en pruebas, cada prueba. */
export interface ServiceExtras {
  license?: LicenseEnvironment
  cloud?: CloudEnvironment
}

/** Sin entorno (pruebas): huella fija, llave pública incluida, sin copia en disco y nube sin almacén seguro. */
function defaultExtras(): Required<ServiceExtras> {
  const machineId = formatMachineId('pos-desktop-tests')
  return {
    license: { machineId, publicKeyPem: LICENSE_PUBLIC_KEY_PEM, mirrorFile: null },
    cloud: {
      store: new CloudConfigStore(join(tmpdir(), 'pos-desktop-cloud-sin-configurar.bin'), {
        isAvailable: () => false,
        encrypt: () => {
          throw new Error('Sin almacén seguro')
        },
        decrypt: () => {
          throw new Error('Sin almacén seguro')
        }
      }),
      workDir: join(tmpdir(), 'pos-desktop-cloud-work'),
      machineId
    }
  }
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
  mediaEnv: { productImagesDir: string } | null = null,
  extras: ServiceExtras = {}
): Services {
  const defaults = defaultExtras()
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
  const backups = new BackupService(ctx, access, audit, settings, backupEnv)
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
    backups,
    reports,
    reportExport: new ReportExportService(reports, audit, () => ctx.clock.now(), () => settings.get('app.timezone')),
    auditView: new AuditViewService(access, audit, settings, ctx.repos.auditQuery),
    license: new LicenseService(ctx, access, audit, extras.license ?? defaults.license),
    cloud: new CloudBackupService(ctx, access, audit, backups, extras.cloud ?? defaults.cloud)
  }
}

import type { DatabaseHandle } from '../database/connection'
import { AuditQueryRepository } from '../database/repositories/audit-query.repository'
import { BackupRepository } from '../database/repositories/backup.repository'
import { CashRepository } from '../database/repositories/cash.repository'
import { CatalogRepository } from '../database/repositories/catalog.repository'
import { InventoryRepository } from '../database/repositories/inventory.repository'
import { ProductRepository } from '../database/repositories/product.repository'
import { RefundRepository } from '../database/repositories/refund.repository'
import { ReportRepository } from '../database/repositories/report.repository'
import { RoleRepository } from '../database/repositories/role.repository'
import { SaleRepository } from '../database/repositories/sale.repository'
import { AuditRepository, SequenceRepository, SettingsRepository } from '../database/repositories/system.repository'
import { UserRepository } from '../database/repositories/user.repository'
import type { Clock } from '../lib/time'
import type { PasswordHasher } from './password'

export interface Repositories {
  users: UserRepository
  roles: RoleRepository
  catalog: CatalogRepository
  products: ProductRepository
  inventory: InventoryRepository
  sales: SaleRepository
  refunds: RefundRepository
  cash: CashRepository
  audit: AuditRepository
  backups: BackupRepository
  reports: ReportRepository
  auditQuery: AuditQueryRepository
  settings: SettingsRepository
  sequences: SequenceRepository
}

/** Dependencias compartidas por todos los servicios. */
export interface ServiceContext {
  handle: DatabaseHandle
  repos: Repositories
  clock: Clock
  hasher: PasswordHasher
}

export function createRepositories(handle: DatabaseHandle): Repositories {
  const { db, sqlite } = handle
  return {
    users: new UserRepository(db),
    roles: new RoleRepository(db),
    catalog: new CatalogRepository(db),
    products: new ProductRepository(db, sqlite),
    inventory: new InventoryRepository(db, sqlite),
    sales: new SaleRepository(db, sqlite),
    refunds: new RefundRepository(db, sqlite),
    cash: new CashRepository(db, sqlite),
    audit: new AuditRepository(db),
    backups: new BackupRepository(db, sqlite),
    reports: new ReportRepository(sqlite),
    auditQuery: new AuditQueryRepository(sqlite),
    settings: new SettingsRepository(db),
    sequences: new SequenceRepository(db)
  }
}

export function createContext(handle: DatabaseHandle, clock: Clock, hasher: PasswordHasher): ServiceContext {
  return { handle, repos: createRepositories(handle), clock, hasher }
}

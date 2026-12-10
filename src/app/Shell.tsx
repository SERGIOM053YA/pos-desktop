import { useState, type ComponentType } from 'react'
import { BarChart3, Boxes, DatabaseBackup, FileSearch, FolderTree, KeyRound, Landmark, LayoutDashboard, LogOut, Package, PackagePlus, ReceiptText, Settings, ShieldCheck, ShoppingCart, Users, Wallet } from 'lucide-react'
import type { PermissionKey } from '@shared/permissions'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { ChangePasswordPage } from '@/pages/auth/ChangePasswordPage'
import { AuditPage } from '@/pages/audit/AuditPage'
import { BackupsPage } from '@/pages/backups/BackupsPage'
import { CashPage } from '@/pages/cash/CashPage'
import { TransfersPage } from '@/pages/cash/TransfersPage'
import { CategoriesPage } from '@/pages/catalog/CategoriesPage'
import { ProductsPage } from '@/pages/catalog/ProductsPage'
import { ReportsPage } from '@/pages/reports/ReportsPage'
import { DashboardPage } from '@/pages/DashboardPage'
import { InventoryPage } from '@/pages/inventory/InventoryPage'
import { StockReceiptPage } from '@/pages/inventory/StockReceiptPage'
import { PosPage } from '@/pages/pos/PosPage'
import { SalesPage } from '@/pages/sales/SalesPage'
import { SettingsPage } from '@/pages/settings/SettingsPage'
import { RolesPage } from '@/pages/users/RolesPage'
import { UsersPage } from '@/pages/users/UsersPage'
import { useSession } from './session'

export type PageId =
  | 'dashboard'
  | 'pos'
  | 'sales'
  | 'cash'
  | 'transfers'
  | 'products' | 'categories' | 'inventory' | 'receipt' | 'users' | 'roles' | 'settings' | 'backups' | 'reports' | 'audit'

export interface PageProps {
  navigate: (page: PageId) => void
}

interface NavItem {
  id: PageId
  label: string
  icon: ComponentType<{ className?: string }>
  /** Basta con uno de estos permisos para ver la opción. */
  anyOf: PermissionKey[]
  component: ComponentType<PageProps>
}

const NAV: NavItem[] = [
  { id: 'dashboard', label: 'Inicio', icon: LayoutDashboard, anyOf: [], component: DashboardPage },
  { id: 'pos', label: 'Punto de venta', icon: ShoppingCart, anyOf: ['sales.create'], component: PosPage },
  { id: 'sales', label: 'Ventas', icon: ReceiptText, anyOf: ['sales.create', 'reports.global', 'reports.own'], component: SalesPage },
  { id: 'cash', label: 'Caja', icon: Wallet, anyOf: ['cash.open', 'cash.movements', 'reports.global'], component: CashPage },
  { id: 'reports', label: 'Reportes', icon: BarChart3, anyOf: ['reports.global', 'reports.own'], component: ReportsPage },
  { id: 'transfers', label: 'Transferencias', icon: Landmark, anyOf: ['payments.verify'], component: TransfersPage },
  { id: 'products', label: 'Productos', icon: Package, anyOf: ['products.view'], component: ProductsPage },
  { id: 'categories', label: 'Categorías', icon: FolderTree, anyOf: ['categories.manage'], component: CategoriesPage },
  { id: 'inventory', label: 'Inventario y lotes', icon: Boxes, anyOf: ['inventory.view'], component: InventoryPage },
  { id: 'receipt', label: 'Entrada de mercancía', icon: PackagePlus, anyOf: ['inventory.receive'], component: StockReceiptPage },
  { id: 'users', label: 'Usuarios', icon: Users, anyOf: ['users.view'], component: UsersPage },
  { id: 'roles', label: 'Roles y permisos', icon: ShieldCheck, anyOf: ['roles.manage'], component: RolesPage },
  { id: 'settings', label: 'Configuración', icon: Settings, anyOf: ['settings.manage'], component: SettingsPage },
  { id: 'backups', label: 'Respaldos', icon: DatabaseBackup, anyOf: ['backups.create', 'backups.restore'], component: BackupsPage },
  { id: 'audit', label: 'Auditoría', icon: FileSearch, anyOf: ['audit.view'], component: AuditPage }
]

/** Layout con menú según permisos. Ocultar opciones es comodidad: Main verifica cada acción. */
export function Shell() {
  const { session, can, logout } = useSession()
  // El punto de venta es la pantalla de inicio para quien vende.
  const [page, setPage] = useState<PageId>(() => (can('sales.create') ? 'pos' : 'dashboard'))
  const [changingPassword, setChangingPassword] = useState(false)
  const items = NAV.filter((n) => n.anyOf.length === 0 || n.anyOf.some((p) => can(p)))
  const current = items.find((n) => n.id === page) ?? items[0]!
  const Page = current.component

  return (
    <div className="flex h-full">
      <aside className="flex w-60 shrink-0 flex-col border-r bg-card">
        <div className="border-b px-5 py-4">
          <div className="text-lg font-bold tracking-tight">POS Desktop</div>
          <div className="text-xs text-muted-foreground">Punto de venta sin conexión</div>
        </div>
        <nav className="flex-1 space-y-0.5 p-3">
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setPage(item.id)}
              className={cn(
                'flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-sm transition-colors',
                item.id === current.id ? 'bg-primary text-primary-foreground' : 'text-foreground hover:bg-muted'
              )}
            >
              <item.icon className="size-4" />
              {item.label}
            </button>
          ))}
        </nav>
        <div className="border-t p-3">
          <div className="px-2 pb-2">
            <div className="truncate text-sm font-medium">{session?.fullName}</div>
            <div className="text-xs text-muted-foreground">
              {session?.roleName} · {session?.username}
            </div>
          </div>
          <Button variant="ghost" size="sm" className="w-full justify-start" onClick={() => setChangingPassword(true)}>
            <KeyRound /> Cambiar contraseña
          </Button>
          <Button variant="ghost" size="sm" className="w-full justify-start text-destructive" onClick={() => void logout()}>
            <LogOut /> Cerrar sesión
          </Button>
        </div>
      </aside>
      <main className="min-w-0 flex-1 overflow-y-auto p-6">
        {/* FE-001: un fallo en una pantalla no tumba el menú; cambiar de pantalla monta un límite nuevo. */}
        <ErrorBoundary key={current.id} area={current.label}>
          <Page navigate={setPage} />
        </ErrorBoundary>
      </main>
      <Dialog open={changingPassword} onOpenChange={setChangingPassword} title="Cambiar contraseña">
        <ChangePasswordPage onDone={() => setChangingPassword(false)} />
      </Dialog>
    </div>
  )
}

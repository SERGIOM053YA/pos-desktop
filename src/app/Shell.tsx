import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type LazyExoticComponent } from 'react'
import {
  BarChart3,
  Boxes,
  DatabaseBackup,
  FileSearch,
  FolderTree,
  KeyRound,
  Landmark,
  LayoutDashboard,
  LogOut,
  Package,
  PackagePlus,
  ReceiptText,
  Settings,
  ShieldCheck,
  ShoppingCart,
  Users,
  Wallet
} from 'lucide-react'
import type { PermissionKey } from '@shared/permissions'
import type { CashRegisterDto } from '@shared/types'
import { AppLogo } from '@/components/AppLogo'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { Dialog } from '@/components/ui/dialog'
import { LoadingState } from '@/components/ui/primitives'
import { api, call } from '@/lib/api'
import { cn, formatTime } from '@/lib/utils'
import { ChangePasswordPage } from '@/pages/auth/ChangePasswordPage'
import { CashPage } from '@/pages/cash/CashPage'
import { TransfersPage } from '@/pages/cash/TransfersPage'
import { DashboardPage } from '@/pages/DashboardPage'
import { PosPage } from '@/pages/pos/PosPage'
import { SalesPage } from '@/pages/sales/SalesPage'
import { CashStatusContext } from './cash-status'
import { useSession } from './session'

/*
 * PERF-002: las pantallas administrativas se cargan bajo demanda (un chunk por pantalla).
 * El punto de venta y las pantallas operativas del cajero van en el bundle inicial para que
 * el arranque del turno sea inmediato.
 */
type PageModule = Promise<{ default: ComponentType<PageProps> }>
const LAZY_LOADERS = {
  products: () => import('@/pages/catalog/ProductsPage').then((m) => ({ default: m.ProductsPage })),
  categories: () => import('@/pages/catalog/CategoriesPage').then((m) => ({ default: m.CategoriesPage })),
  inventory: () => import('@/pages/inventory/InventoryPage').then((m) => ({ default: m.InventoryPage })),
  receipt: () => import('@/pages/inventory/StockReceiptPage').then((m) => ({ default: m.StockReceiptPage })),
  reports: () => import('@/pages/reports/ReportsPage').then((m) => ({ default: m.ReportsPage })),
  users: () => import('@/pages/users/UsersPage').then((m) => ({ default: m.UsersPage })),
  roles: () => import('@/pages/users/RolesPage').then((m) => ({ default: m.RolesPage })),
  settings: () => import('@/pages/settings/SettingsPage').then((m) => ({ default: m.SettingsPage })),
  backups: () => import('@/pages/backups/BackupsPage').then((m) => ({ default: m.BackupsPage })),
  audit: () => import('@/pages/audit/AuditPage').then((m) => ({ default: m.AuditPage }))
} satisfies Record<string, () => PageModule>
type LazyPageId = keyof typeof LAZY_LOADERS

/**
 * Componentes lazy por pantalla. React.lazy recuerda una carga fallida, así que «Reintentar» descarta el
 * componente y crea uno nuevo que vuelve a pedir el chunk.
 */
const lazyPages = new Map<LazyPageId, LazyExoticComponent<ComponentType<PageProps>>>()
function lazyPage(id: LazyPageId): LazyExoticComponent<ComponentType<PageProps>> {
  let page = lazyPages.get(id)
  if (!page) {
    page = lazy(LAZY_LOADERS[id])
    lazyPages.set(id, page)
  }
  return page
}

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

type GroupId = 'operation' | 'catalog' | 'admin'

interface NavItem {
  id: PageId
  label: string
  group: GroupId
  icon: ComponentType<{ className?: string }>
  /** Basta con uno de estos permisos para ver la opción. */
  anyOf: PermissionKey[]
  /** Pantalla en el bundle inicial; las administrativas se cargan bajo demanda (LAZY_LOADERS). */
  component?: ComponentType<PageProps>
}

const GROUPS: Array<{ id: GroupId; label: string }> = [
  { id: 'operation', label: 'Operación' },
  { id: 'catalog', label: 'Catálogo e inventario' },
  { id: 'admin', label: 'Administración' }
]

const NAV: NavItem[] = [
  { id: 'dashboard', label: 'Inicio', group: 'operation', icon: LayoutDashboard, anyOf: [], component: DashboardPage },
  { id: 'pos', label: 'Punto de venta', group: 'operation', icon: ShoppingCart, anyOf: ['sales.create'], component: PosPage },
  { id: 'sales', label: 'Ventas', group: 'operation', icon: ReceiptText, anyOf: ['sales.create', 'reports.global', 'reports.own'], component: SalesPage },
  { id: 'cash', label: 'Caja', group: 'operation', icon: Wallet, anyOf: ['cash.open', 'cash.movements', 'reports.global'], component: CashPage },
  { id: 'transfers', label: 'Transferencias', group: 'operation', icon: Landmark, anyOf: ['payments.verify'], component: TransfersPage },
  { id: 'products', label: 'Productos', group: 'catalog', icon: Package, anyOf: ['products.view'] },
  { id: 'categories', label: 'Categorías', group: 'catalog', icon: FolderTree, anyOf: ['categories.manage'] },
  { id: 'inventory', label: 'Inventario y lotes', group: 'catalog', icon: Boxes, anyOf: ['inventory.view'] },
  { id: 'receipt', label: 'Entrada de mercancía', group: 'catalog', icon: PackagePlus, anyOf: ['inventory.receive'] },
  { id: 'reports', label: 'Reportes', group: 'admin', icon: BarChart3, anyOf: ['reports.global', 'reports.own'] },
  { id: 'users', label: 'Usuarios', group: 'admin', icon: Users, anyOf: ['users.view'] },
  { id: 'roles', label: 'Roles y permisos', group: 'admin', icon: ShieldCheck, anyOf: ['roles.manage'] },
  { id: 'settings', label: 'Configuración', group: 'admin', icon: Settings, anyOf: ['settings.manage'] },
  { id: 'backups', label: 'Respaldos', group: 'admin', icon: DatabaseBackup, anyOf: ['backups.create', 'backups.restore'] },
  { id: 'audit', label: 'Auditoría', group: 'admin', icon: FileSearch, anyOf: ['audit.view'] }
]

/** Pantallas donde cambia el estado de la caja: al salir de ellas se refresca el indicador. */
const CASH_PAGES: ReadonlySet<PageId> = new Set<PageId>(['cash', 'pos'])

type CashState = { state: 'loading' } | { state: 'open'; register: CashRegisterDto } | { state: 'closed' } | { state: 'error' }

const initials = (name: string | undefined) =>
  (name ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('') || '?'

/**
 * Layout con menú agrupado según permisos, barra superior con el estado de la caja y pantallas
 * administrativas bajo demanda. Ocultar opciones es comodidad: Main verifica cada acción.
 * Por debajo de 1280 px el menú se reduce a iconos para dejar espacio al punto de venta.
 */
export function Shell() {
  const { session, can, logout } = useSession()
  // El punto de venta es la pantalla de inicio para quien vende.
  const [page, setPage] = useState<PageId>(() => (can('sales.create') ? 'pos' : 'dashboard'))
  const [changingPassword, setChangingPassword] = useState(false)
  const [cash, setCash] = useState<CashState>({ state: 'loading' })
  const items = NAV.filter((n) => n.anyOf.length === 0 || n.anyOf.some((p) => can(p)))
  const current = items.find((n) => n.id === page) ?? items[0]!
  const [attempt, setAttempt] = useState(0)
  const Page = current.component ?? lazyPage(current.id as LazyPageId)
  const canOpenCash = items.some((n) => n.id === 'cash')

  // Una consulta por evento (montaje, cambio de pantalla de caja/POS o aviso de una pantalla), nunca por render.
  const cashSeq = useRef(0)
  const refreshCash = useCallback(async () => {
    const id = ++cashSeq.current
    try {
      const register = await call(api().cash.current())
      if (id === cashSeq.current) setCash(register ? { state: 'open', register } : { state: 'closed' })
    } catch {
      if (id === cashSeq.current) setCash({ state: 'error' })
    }
  }, [])
  const cashApi = useMemo(
    () => ({
      refresh: () => void refreshCash(),
      // El POS ya consultó la caja al montar: se reutiliza su resultado en lugar de repetir la llamada.
      report: (register: CashRegisterDto | null | 'error') => {
        ++cashSeq.current
        setCash(register === 'error' ? { state: 'error' } : register ? { state: 'open', register } : { state: 'closed' })
      }
    }),
    [refreshCash]
  )

  // Al montar y al salir de Caja o del POS. Si el destino es el POS no se consulta aquí: el POS consulta la
  // caja al montar e informa el resultado con report(), así Caja → POS hace una sola llamada.
  const previous = useRef<PageId | null>(null)
  useEffect(() => {
    const prev = previous.current
    previous.current = current.id
    if (current.id === 'pos') return
    if (prev === null || (prev !== current.id && CASH_PAGES.has(prev))) void refreshCash()
  }, [current.id, refreshCash])

  // Si el POS no llegó a informar (p. ej. falló al renderizar), el indicador no se queda en «Consultando».
  useEffect(() => {
    if (cash.state !== 'loading') return
    const t = window.setTimeout(() => void refreshCash(), 2000)
    return () => window.clearTimeout(t)
  }, [cash.state, refreshCash])

  // Con poca altura el menú se desplaza: la opción activa siempre queda a la vista.
  const navRef = useRef<HTMLElement>(null)
  useEffect(() => {
    navRef.current?.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [current.id])

  const retryPage = () => {
    if (!current.component) lazyPages.delete(current.id as LazyPageId)
    setAttempt((n) => n + 1)
  }

  const groupLabel = GROUPS.find((g) => g.id === current.group)?.label

  return (
    <div className="flex h-full">
      <aside className="flex w-16 shrink-0 flex-col bg-sidebar text-sidebar-foreground xl:w-60" aria-label="Menú principal">
        <div className="flex h-14 shrink-0 items-center gap-2.5 border-b border-white/10 px-3.5 xl:px-4">
          <AppLogo className="size-9 shrink-0" />
          <div className="min-w-0 max-xl:sr-only">
            <div className="truncate text-[15px] font-semibold text-white">POS Desktop</div>
            <div className="truncate text-[11px] text-sidebar-muted">Punto de venta sin conexión</div>
          </div>
        </div>
        <nav ref={navRef} className="scroll-dark relative min-h-0 flex-1 overflow-y-auto px-2 py-2.5 xl:px-3">
          {GROUPS.map((g) => {
            const groupItems = items.filter((n) => n.group === g.id)
            if (groupItems.length === 0) return null
            return (
              <div key={g.id} className="mb-2 last:mb-0" role="group" aria-label={g.label}>
                <div className="mb-1 px-3 text-[11px] font-semibold uppercase tracking-wider text-sidebar-muted max-xl:sr-only">{g.label}</div>
                <div className="mx-auto mb-1.5 h-px w-8 bg-white/10 xl:hidden" aria-hidden />
                <div className="space-y-0.5">
                  {groupItems.map((item) => {
                    const active = item.id === current.id
                    return (
                      <button
                        key={item.id}
                        type="button"
                        title={item.label}
                        aria-current={active ? 'page' : undefined}
                        onClick={() => setPage(item.id)}
                        className={cn(
                          'relative flex h-8 w-full items-center gap-3 rounded-md px-3 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300 max-xl:justify-center max-xl:px-0',
                          active ? 'bg-primary font-medium text-white shadow-sm' : 'text-sidebar-foreground hover:bg-sidebar-hover hover:text-white'
                        )}
                      >
                        {active && <span className="absolute inset-y-1.5 -left-2 w-1 rounded-r bg-sky-300 xl:-left-3" aria-hidden />}
                        <item.icon className="size-[18px] shrink-0" />
                        <span className="truncate max-xl:sr-only">{item.label}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </nav>
        <div className="shrink-0 border-t border-white/10 p-2 xl:p-3">
          <div className="mb-1.5 flex items-center gap-2.5 rounded-md bg-white/5 p-1.5 max-xl:justify-center">
            <div className="grid size-8 shrink-0 place-items-center rounded-full bg-sky-300 text-xs font-bold text-slate-900" aria-hidden>
              {initials(session?.fullName)}
            </div>
            <div className="min-w-0 max-xl:sr-only">
              <div className="truncate text-sm font-medium text-white">{session?.fullName}</div>
              <div className="truncate text-xs text-sidebar-muted">
                {session?.roleName} · {session?.username}
              </div>
            </div>
          </div>
          <SidebarAction icon={KeyRound} label="Cambiar contraseña" onClick={() => setChangingPassword(true)} />
          <SidebarAction icon={LogOut} label="Cerrar sesión" danger onClick={() => void logout()} />
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between gap-4 border-b bg-card px-4 xl:px-6">
          <div className="min-w-0">
            {groupLabel && <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{groupLabel}</p>}
            <p className="truncate text-base font-semibold leading-tight" data-testid="current-screen">
              {current.label}
            </p>
          </div>
          <CashIndicator cash={cash} onOpen={canOpenCash ? () => setPage('cash') : undefined} />
        </header>
        <main className="min-h-0 flex-1 overflow-y-auto p-4 xl:p-6">
          <CashStatusContext.Provider value={cashApi}>
            {/* FE-001: un fallo en una pantalla (o al cargar su chunk) no tumba el menú; cambiar de pantalla monta un límite nuevo. */}
            <ErrorBoundary key={`${current.id}:${attempt}`} area={current.label} onReset={retryPage}>
              <Suspense fallback={<LoadingState label={`Cargando ${current.label}…`} />}>
                <Page navigate={setPage} />
              </Suspense>
            </ErrorBoundary>
          </CashStatusContext.Provider>
        </main>
      </div>
      <Dialog open={changingPassword} onOpenChange={setChangingPassword} title="Cambiar contraseña">
        <ChangePasswordPage onDone={() => setChangingPassword(false)} />
      </Dialog>
    </div>
  )
}

function SidebarAction({ icon: Icon, label, danger, onClick }: { icon: ComponentType<{ className?: string }>; label: string; danger?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      title={label}
      onClick={onClick}
      className={cn(
        'flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300 max-xl:justify-center',
        danger ? 'text-red-300 hover:bg-red-500/15 hover:text-red-200' : 'text-sidebar-foreground hover:bg-sidebar-hover hover:text-white'
      )}
    >
      <Icon className="size-4 shrink-0" />
      <span className="max-xl:sr-only">{label}</span>
    </button>
  )
}

/** Indicador en vivo de la caja. Con permiso de Caja es un botón que lleva directo a esa pantalla. */
function CashIndicator({ cash, onOpen }: { cash: CashState; onOpen?: () => void }) {
  const open = cash.state === 'open'
  const title = cash.state === 'loading' ? 'Consultando caja…' : open ? 'Caja abierta' : cash.state === 'closed' ? 'Caja cerrada' : 'Caja sin consultar'
  const detail = open ? `${cash.register.openedByName} · desde ${formatTime(cash.register.openedAt)}` : cash.state === 'closed' ? 'Abre la caja para vender' : null
  const tone = open
    ? 'border-success/30 bg-success-soft text-success-strong'
    : cash.state === 'closed'
      ? 'border-warning/30 bg-warning-soft text-warning-strong'
      : 'border-slate-300 bg-muted text-muted-foreground'
  const body = (
    <>
      <span className={cn('size-2.5 shrink-0 rounded-full', open ? 'bg-success' : cash.state === 'closed' ? 'bg-warning' : 'bg-slate-400')} aria-hidden />
      <span className="flex min-w-0 flex-col items-start leading-tight">
        <span className="text-sm font-semibold">{title}</span>
        {detail && <span className="truncate text-[11px] opacity-90 max-lg:hidden">{detail}</span>}
      </span>
      {onOpen && <Wallet className="size-4 shrink-0 opacity-80" aria-hidden />}
    </>
  )
  const className = cn('flex h-10 max-w-72 items-center gap-2.5 rounded-lg border px-3', tone)
  if (!onOpen) {
    return (
      <div className={className} role="status" aria-label={title} data-cash-state={cash.state}>
        {body}
      </div>
    )
  }
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`${title}. Ir a la pantalla de Caja`}
      data-cash-state={cash.state}
      className={cn(className, 'transition-colors hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2')}
    >
      {body}
    </button>
  )
}

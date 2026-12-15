import { useEffect, useRef, useState, type KeyboardEvent, type WheelEvent } from 'react'
import { toast } from 'sonner'
import { ChevronDown, ChevronUp, LayoutGrid, PackageSearch } from 'lucide-react'
import type { CategoryDto, ProductDto } from '@shared/types'
import { ProductThumb } from '@/components/ProductThumb'
import { Card } from '@/components/ui/primitives'
import { api, call, errorMessage } from '@/lib/api'
import { cn, money, qty } from '@/lib/utils'

const STORAGE_KEY = 'pos.quickCatalog.collapsed'
/** Tope de productos por categoría en la grilla; el resto se encuentra con el buscador. */
export const QUICK_CATALOG_LIMIT = 60

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

/**
 * Catálogo rápido del punto de venta: pestañas de categorías activas y tarjetas de producto que se
 * agregan con un clic o toque. Las tarjetas no roban el foco del buscador, así el escáner sigue
 * escribiendo ahí. Se puede ocultar para quien solo usa escáner (la preferencia se recuerda).
 * Consulta al Main Process solo al montar y al cambiar de categoría.
 */
export function QuickCatalog({ onPick, refreshKey = 0 }: { onPick: (product: ProductDto) => void; refreshKey?: number }) {
  const [collapsed, setCollapsed] = useState(readCollapsed)
  const [categories, setCategories] = useState<CategoryDto[]>([])
  const [categoryId, setCategoryId] = useState<number | null>(null)
  const [products, setProducts] = useState<ProductDto[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** Tarjeta que recibe el Tab (tabulación itinerante): la grilla ocupa una sola parada de Tab. */
  const [active, setActive] = useState(0)
  const grid = useRef<HTMLUListElement>(null)
  const loadedKey = useRef<string | null>(null)

  useEffect(() => {
    let alive = true
    call(api().catalog.categories())
      .then((list) => alive && setCategories((list ?? []).filter((c) => c.isActive)))
      .catch(() => alive && setCategories([]))
    return () => {
      alive = false
    }
  }, [])

  // Se consulta al montar, al cambiar de categoría y tras cada venta/apartado/retoma (refreshKey),
  // para que la existencia mostrada no quede vieja. Al refrescar no se vacía la grilla (sin parpadeo).
  useEffect(() => {
    if (collapsed) return
    let alive = true
    const key = String(categoryId)
    const isRefresh = loadedKey.current === key
    if (!isRefresh) {
      setProducts(null)
      setActive(0)
    }
    loadedKey.current = key
    call(api().products.search({ query: '', categoryId, limit: QUICK_CATALOG_LIMIT }))
      .then((r) => {
        if (!alive) return
        setProducts(r?.items ?? [])
        setError(null)
      })
      .catch((e) => {
        if (!alive) return
        // Si solo falló la actualización de existencias, la grilla válida se conserva.
        if (isRefresh) return void toast.warning(`No se pudo actualizar el catálogo rápido: ${errorMessage(e)}`)
        setProducts([])
        setError(errorMessage(e))
      })
    return () => {
      alive = false
    }
  }, [categoryId, collapsed, refreshKey])

  const toggle = () => {
    const next = !collapsed
    setCollapsed(next)
    if (next) loadedKey.current = null
    try {
      window.localStorage.setItem(STORAGE_KEY, next ? '1' : '0')
    } catch {
      // Sin almacenamiento local la preferencia dura solo esta sesión.
    }
  }

  /** ← → Inicio Fin recorren las tarjetas (↑ ↓ siguen siendo del carrito). */
  const onGridKey = (e: KeyboardEvent<HTMLUListElement>) => {
    if (!products?.length) return
    const last = products.length - 1
    const cur = Math.min(active, last) // la grilla pudo encoger tras un refresco
    const next =
      e.key === 'ArrowRight' ? Math.min(last, cur + 1) : e.key === 'ArrowLeft' ? Math.max(0, cur - 1) : e.key === 'Home' ? 0 : e.key === 'End' ? last : null
    if (next === null) return
    e.preventDefault()
    setActive(next)
    grid.current?.querySelectorAll<HTMLButtonElement>('button')[next]?.focus()
  }

  /** La rueda vertical del mouse desplaza las pastillas en horizontal (la barra de desplazamiento está oculta). */
  const onPillsWheel = (e: WheelEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    if (el.scrollWidth <= el.clientWidth || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return
    el.scrollLeft += e.deltaY
  }

  const tabs: Array<{ id: number | null; name: string }> = [{ id: null, name: 'Todos' }, ...categories.map((c) => ({ id: c.id, name: c.name }))]

  return (
    <Card className="shrink-0 overflow-hidden" data-testid="quick-catalog">
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <LayoutGrid className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="shrink-0 text-sm font-semibold">Catálogo rápido</span>
        {!collapsed && (
          <div
            role="group"
            aria-label="Categorías del catálogo rápido"
            onWheel={onPillsWheel}
            className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto py-0.5 [mask-image:linear-gradient(to_right,#000_calc(100%-2rem),transparent)] [scrollbar-width:none] pr-8"
          >
            {tabs.map((t) => {
              const active = t.id === categoryId
              return (
                <button
                  key={t.id ?? 'all'}
                  type="button"
                  aria-pressed={active}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setCategoryId(t.id)}
                  className={cn(
                    'h-7 shrink-0 rounded-full border px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    active ? 'border-primary bg-primary text-white' : 'border-slate-300 bg-card text-slate-700 hover:bg-muted'
                  )}
                >
                  {t.name}
                </button>
              )
            })}
          </div>
        )}
        <button
          type="button"
          onClick={toggle}
          aria-expanded={!collapsed}
          aria-label={collapsed ? 'Mostrar catálogo rápido' : 'Ocultar catálogo rápido'}
          title={collapsed ? 'Mostrar catálogo rápido' : 'Ocultar catálogo rápido'}
          className="ml-auto grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {collapsed ? <ChevronDown className="size-4" /> : <ChevronUp className="size-4" />}
        </button>
      </div>
      {!collapsed && (
        <section
          aria-label="Productos del catálogo rápido"
          className="max-h-[9.75rem] overflow-y-auto p-2 [@media(max-height:760px)]:max-h-[5.5rem]"
        >
          {products === null && (
            <p role="status" className="px-1 py-6 text-center text-sm text-muted-foreground">
              Cargando productos…
            </p>
          )}
          {products !== null && products.length === 0 && (
            <div className="flex items-center justify-center gap-2 px-1 py-6 text-sm text-muted-foreground">
              <PackageSearch className="size-5" aria-hidden />
              {error ? `No se pudo cargar el catálogo: ${error}` : 'No hay productos activos en esta categoría.'}
            </div>
          )}
          {products !== null && products.length > 0 && (
            <ul ref={grid} className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-2" onKeyDown={onGridKey}>
              {products.map((p, index) => {
                const out = p.stock <= 0
                return (
                  <li key={p.id}>
                    <button
                      type="button"
                      aria-label={`Agregar ${p.name} al carrito, ${money(p.salePrice)}`}
                      tabIndex={index === Math.min(active, products.length - 1) ? 0 : -1}
                      onFocus={() => setActive(index)}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => onPick(p)}
                      className="flex h-[4.5rem] w-full items-center gap-2 rounded-md border border-slate-200 bg-card px-2 py-1.5 text-left shadow-xs transition-colors hover:border-primary hover:bg-primary-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {/* Bloque 4A: miniatura del producto o marcador limpio sin imagen. */}
                      <ProductThumb imagePath={p.imagePath} name={p.name} className="size-11" />
                      <span className="flex h-full min-w-0 flex-1 flex-col justify-between">
                        <span className="line-clamp-2 text-xs font-medium leading-snug text-foreground">{p.name}</span>
                        <span className="flex items-baseline justify-between gap-1">
                          <span className="text-sm font-semibold tabular-nums text-foreground">{money(p.salePrice)}</span>
                          <span className={cn('truncate text-[11px] tabular-nums', out ? 'font-medium text-destructive' : 'text-muted-foreground')}>
                            {out ? 'Sin existencia' : qty(p.stock, p.factor, p.baseUnit, p.factor === 1 ? undefined : p.unitCode)}
                          </span>
                        </span>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      )}
    </Card>
  )
}

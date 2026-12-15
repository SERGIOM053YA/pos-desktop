import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Ban, Banknote, Hand, ListRestart, Percent, ScanBarcode, ShoppingCart, Trash2, Wallet } from 'lucide-react'
import type { DiscountSpec } from '@shared/pricing'
import type { PaymentsInput } from '@shared/schemas'
import type { HeldSaleDto, LowStockDto, ProductDto } from '@shared/types'
import type { PageProps } from '@/app/Shell'
import { useCashStatus } from '@/app/cash-status'
import { useSession } from '@/app/session'
import { useStockAlerts } from '@/app/stock-alerts'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { ProductPicker } from '@/components/ProductPicker'
import { Button } from '@/components/ui/button'
import { Alert, Badge, Card, Kbd, LoadingState, Table, TBody, Td, Th, THead, Tr } from '@/components/ui/primitives'
import { api, ApiError, call, errorMessage } from '@/lib/api'
import { useLoad } from '@/lib/hooks'
import { cn, formatDateTime, money, qty } from '@/lib/utils'
import { addToCart, computeTotals, isWeighted, newKey, qtyInCart, toLines, unitPriceOf, type CartItem } from './cart'
import { AuthorizationDialog, DiscountDialog, HeldSalesDialog, QuantityDialog, SaleDoneDialog } from './dialogs'
import { PaymentDialog } from './PaymentDialog'
import { QuickCatalog } from './QuickCatalog'
import { clearCartAction, resolvePosShortcut } from './shortcuts'

type DoneInfo = { saleId: number; folio: string; total: number; change: number; pending: boolean }

/**
 * Punto de venta (RF-009). Atajos (RNF-007): F2 buscar, F4 apartar, F6 ventas en espera, F12 cobrar,
 * Supr quitar línea, ↑/↓ elegir línea (estos tres solo fuera de campos de texto). El Main Process recalcula precios y valida todo al confirmar.
 */
export function PosPage({ navigate }: PageProps) {
  const { can } = useSession()
  const register = useLoad(() => call(api().cash.current()), [])
  const [items, setItems] = useState<CartItem[]>([])
  const [selected, setSelected] = useState(0)
  // La línea seleccionada (la última agregada o la elegida con ↑↓) siempre queda a la vista en el carrito.
  const cartScroll = useRef<HTMLDivElement>(null)
  useEffect(() => {
    cartScroll.current?.querySelector<HTMLElement>('tr[data-selected]')?.scrollIntoView?.({ block: 'nearest' })
  }, [selected, items.length])
  const [saleDiscount, setSaleDiscount] = useState<DiscountSpec | null>(null)
  const [heldSaleId, setHeldSaleId] = useState<number | null>(null)

  const [qtyFor, setQtyFor] = useState<{ product: ProductDto; key: number | null; initial: number | null } | null>(null)
  const [discountFor, setDiscountFor] = useState<'sale' | number | null>(null)
  const [paying, setPaying] = useState(false)
  const [payError, setPayError] = useState<string | null>(null)
  const [authReason, setAuthReason] = useState<string | null>(null)
  const [authError, setAuthError] = useState<string | null>(null)
  const [pendingPayments, setPendingPayments] = useState<PaymentsInput | null>(null)
  const [busy, setBusy] = useState(false)
  const [heldOpen, setHeldOpen] = useState(false)
  const [done, setDone] = useState<DoneInfo | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const scanRef = useRef<HTMLInputElement>(null)
  const [heldCount, setHeldCount] = useState(0)
  const cashStatus = useCashStatus()
  const stockAlerts = useStockAlerts()
  /** Sube tras cada venta, apartado o retoma para que el catálogo rápido traiga existencias frescas. */
  const [catalogVersion, setCatalogVersion] = useState(0)

  // El indicador de caja del Shell reutiliza esta consulta en lugar de repetirla.
  useEffect(() => {
    if (register.loading) return
    cashStatus.report(register.error ? 'error' : (register.data ?? null))
  }, [register.loading, register.data, register.error, cashStatus])

  // Contador de ventas en espera: se consulta al montar y tras apartar, retomar o cerrar la lista.
  const loadHeldCount = useCallback(async () => {
    try {
      setHeldCount((await call(api().sales.held()))?.length ?? 0)
    } catch {
      setHeldCount(0)
    }
  }, [])
  useEffect(() => {
    if (register.data) void loadHeldCount()
  }, [register.data, loadHeldCount])

  const totals = useMemo(() => computeTotals(items, saleDiscount), [items, saleDiscount])
  const total = totals.priced?.total ?? 0
  const dialogOpen =
    qtyFor !== null || discountFor !== null || paying || authReason !== null || heldOpen || done !== null || confirmClear

  const focusScan = useCallback(() => window.setTimeout(() => scanRef.current?.focus(), 30), [])

  const resetCart = useCallback(() => {
    setItems([])
    setSaleDiscount(null)
    setHeldSaleId(null)
    setSelected(0)
  }, [])

  /** UX-002: el botón «Vaciar» nunca borra un carrito con artículos sin confirmación. */
  const requestClear = () => {
    if (clearCartAction(items.length) === 'confirm') setConfirmClear(true)
    else resetCart()
  }

  const addProduct = (product: ProductDto, qtyBase: number) => {
    if (!product.isActive) {
      toast.error(`«${product.name}» está inactivo y no puede venderse`)
      return
    }
    const wanted = qtyInCart(items, product.id) + qtyBase
    if (wanted > product.stock) toast.warning(`Existencia de «${product.name}»: ${qty(product.stock, product.factor, product.baseUnit)}`)
    const r = addToCart(items, product, qtyBase)
    setItems(r.items)
    setSelected(r.index)
  }

  const onPick = (product: ProductDto) => {
    if (isWeighted(product)) setQtyFor({ product, key: null, initial: null })
    else addProduct(product, 1)
  }

  /** Clic en el catálogo rápido: mismo flujo que el escáner y el foco regresa al buscador. */
  const onCatalogPick = (product: ProductDto) => {
    onPick(product)
    if (!isWeighted(product)) focusScan()
  }

  const onQtyConfirm = (value: number) => {
    if (!qtyFor) return
    if (qtyFor.key === null) addProduct(qtyFor.product, value)
    else setItems((list) => list.map((i) => (i.key === qtyFor.key ? { ...i, qty: value } : i)))
    setQtyFor(null)
    focusScan()
  }

  const removeLine = (index: number) => {
    setItems((list) => list.filter((_, i) => i !== index))
    setSelected((s) => Math.max(0, Math.min(s, items.length - 2)))
  }

  const togglePriceType = (item: CartItem) => {
    if (item.product.wholesalePrice === null) return
    setItems((list) => list.map((i) => (i.key === item.key ? { ...i, priceType: i.priceType === 'retail' ? 'wholesale' : 'retail' } : i)))
  }

  const openPayment = () => {
    if (items.length === 0) return toast.info('El carrito está vacío')
    if (totals.error) return toast.error(totals.error)
    setPayError(null)
    setPaying(true)
  }

  const submitSale = async (payments: PaymentsInput, authorization?: { username: string; password: string }) => {
    setBusy(true)
    try {
      const r = await call(
        api().sales.complete({ heldSaleId, lines: toLines(items), saleDiscount, payments, authorization: authorization ?? null })
      )
      setPaying(false)
      setAuthReason(null)
      setPendingPayments(null)
      resetCart()
      setCatalogVersion((v) => v + 1)
      setDone({
        saleId: r.sale.id,
        folio: r.sale.folio ?? '',
        total: r.sale.total,
        change: r.change,
        pending: r.sale.hasPendingTransfer
      })
      // Bloque 4A: aviso discreto (no bloquea el cobro) y contador en vivo de la barra superior.
      notifyLowStock(r.lowStock ?? [])
      stockAlerts.refresh()
    } catch (e) {
      if (e instanceof ApiError && e.code === 'AUTHORIZATION_REQUIRED') {
        setPendingPayments(payments)
        setPaying(false)
        setAuthError(authorization ? e.message : null)
        setAuthReason(e.message)
      } else if (authorization) {
        setAuthError(errorMessage(e))
      } else {
        setPayError(errorMessage(e))
      }
      if (e instanceof ApiError && e.code === 'NO_OPEN_REGISTER') {
        void register.reload()
        cashStatus.refresh()
      }
    } finally {
      setBusy(false)
    }
  }

  const hold = async () => {
    if (items.length === 0) return toast.info('El carrito está vacío')
    try {
      await call(api().sales.hold({ heldSaleId, lines: toLines(items), saleDiscount }))
      toast.success('Venta apartada')
      resetCart()
      setCatalogVersion((v) => v + 1)
      void loadHeldCount()
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }

  const resume = async (held: HeldSaleDto) => {
    if (items.length > 0) return toast.warning('Aparta o vacía el carrito actual antes de retomar otra venta')
    try {
      const products = await Promise.all(held.lines.map((l) => call(api().products.get({ productId: l.productId }))))
      setItems(
        held.lines.map((l, i) => ({
          key: newKey(),
          product: products[i]!,
          qty: l.qty,
          priceType: l.priceType,
          discount: l.discountAmount > 0 ? { kind: 'amount', value: l.discountAmount } : null
        }))
      )
      setSaleDiscount(held.saleDiscount > 0 ? { kind: 'amount', value: held.saleDiscount } : null)
      setHeldSaleId(held.id)
      setSelected(0)
      setHeldOpen(false)
      setCatalogVersion((v) => v + 1)
      void loadHeldCount()
      focusScan()
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }

  // Atajos de teclado globales mientras no haya un diálogo abierto (UX-001, FE-004).
  // useEffectEvent siempre ve el estado más reciente, así el listener se registra una sola vez.
  const onShortcutKey = useEffectEvent((e: KeyboardEvent) => {
    const action = resolvePosShortcut(e, { dialogOpen, hasItems: items.length > 0 })
    if (action === null) return
    e.preventDefault()
    switch (action) {
      case 'focusSearch':
        scanRef.current?.focus()
        scanRef.current?.select()
        break
      case 'pay':
        openPayment()
        break
      case 'hold':
        void hold()
        break
      case 'openHeld':
        setHeldOpen(true)
        break
      case 'removeLine':
        removeLine(selected)
        break
      case 'selectNext':
        setSelected((s) => Math.min(items.length - 1, s + 1))
        break
      case 'selectPrev':
        setSelected((s) => Math.max(0, s - 1))
        break
    }
  })

  useEffect(() => {
    const listener = (e: KeyboardEvent) => onShortcutKey(e)
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
  }, [])

  if (register.loading && !register.data) return <LoadingState label="Consultando la caja…" />
  if (register.error) return <Alert>{register.error}</Alert>
  if (!register.data) {
    return (
      <div className="mx-auto mt-12 max-w-md">
        <Card className="p-8 text-center">
          <div className="mx-auto mb-4 grid size-14 place-items-center rounded-full bg-warning-soft">
            <Wallet className="size-7 text-warning-strong" aria-hidden />
          </div>
          <h2 className="text-lg font-semibold">No hay caja abierta</h2>
          <p className="mt-1 text-sm text-muted-foreground">Para vender se necesita una sesión de caja abierta.</p>
          <div className="mt-6 flex justify-center gap-2">
            {can('cash.open') ? (
              <Button onClick={() => navigate('cash')}>Abrir caja</Button>
            ) : (
              <p className="text-sm">Pide a un administrador que abra la caja.</p>
            )}
            <Button variant="outline" onClick={() => void register.reload()}>
              Actualizar
            </Button>
          </div>
        </Card>
      </div>
    )
  }

  const priced = totals.priced
  const lineCount = items.length
  return (
    <div className="flex h-full min-h-[480px] gap-4">
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <div className="flex items-center gap-3">
          <div className="relative flex-1">
            <ScanBarcode className="pointer-events-none absolute left-3.5 top-1/2 z-10 size-5 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <ProductPicker
              inputRef={scanRef}
              autoFocus
              onPick={onPick}
              className="h-12 rounded-lg pl-11 text-base shadow-card"
              placeholder="Escanea o busca un producto (F2)"
            />
          </div>
          {heldSaleId !== null && <Badge tone="warning">Venta retomada</Badge>}
        </div>

        {can('products.view') && <QuickCatalog onPick={onCatalogPick} refreshKey={catalogVersion} />}

        <Card className="flex min-h-[180px] flex-1 flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b px-4 py-2">
            <span className="text-sm font-semibold">Carrito</span>
            <span className="text-xs text-muted-foreground">
              {lineCount === 0 ? 'Sin artículos' : `${lineCount} ${lineCount === 1 ? 'línea' : 'líneas'}`}
            </span>
          </div>
          <div ref={cartScroll} className="min-h-0 flex-1 overflow-auto">
            <Table aria-label="Carrito de la venta" className="[&_td]:py-1.5">
              <THead>
                <Tr>
                  <Th>Producto</Th>
                  <Th className="text-right">Cantidad</Th>
                  <Th className="text-right">Precio</Th>
                  <Th className="text-right">Desc.</Th>
                  <Th className="text-right">Importe</Th>
                  <Th className="w-10">
                    <span className="sr-only">Acciones</span>
                  </Th>
                </Tr>
              </THead>
              <TBody>
                {items.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-3 py-10 text-center">
                      <ShoppingCart className="mx-auto mb-2 size-9 text-slate-400" aria-hidden />
                      <p className="font-medium">El carrito está vacío</p>
                      <p className="mt-0.5 text-sm text-muted-foreground">Escanea un código o busca por nombre para empezar.</p>
                    </td>
                  </tr>
                )}
                {items.map((item, index) => {
                  const line = priced?.lines[index]
                  const isSelected = index === selected
                  return (
                    <Tr
                      key={item.key}
                      data-selected={isSelected || undefined}
                      onClick={() => setSelected(index)}
                      className={cn(
                        'cursor-pointer',
                        isSelected && 'bg-primary-soft shadow-[inset_4px_0_0_var(--color-primary)] hover:bg-primary-soft'
                      )}
                    >
                      <Td className="max-w-0 min-w-36 py-1.5">
                        {isSelected && <span className="sr-only">Línea seleccionada: </span>}
                        <div className="truncate font-medium">{item.product.name}</div>
                        <div className="truncate text-xs text-muted-foreground">{item.product.primaryBarcode ?? item.product.internalCode}</div>
                      </Td>
                      <Td className="py-1.5 text-right">
                        <button
                          type="button"
                          aria-label={`Cambiar cantidad de ${item.product.name}`}
                          className="rounded-md border border-slate-300 bg-card px-2 py-1 font-medium tabular-nums hover:border-primary hover:bg-primary-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() => setQtyFor({ product: item.product, key: item.key, initial: item.qty })}
                        >
                          {qty(item.qty, item.product.factor, item.product.baseUnit)}
                        </button>
                      </Td>
                      <Td className="text-right tabular-nums">
                        <div>{money(unitPriceOf(item))}</div>
                        {item.product.wholesalePrice !== null && (
                          <button
                            type="button"
                            className={cn(
                              'mt-0.5 rounded px-1 text-[11px] font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                              item.priceType === 'wholesale' ? 'bg-info-soft text-info-strong' : 'text-primary'
                            )}
                            onClick={() => togglePriceType(item)}
                          >
                            {item.priceType === 'wholesale' ? 'Mayoreo · usar normal' : 'Usar mayoreo'}
                          </button>
                        )}
                      </Td>
                      <Td className="text-right tabular-nums">
                        <button
                          type="button"
                          aria-label={`Descuento de ${item.product.name}`}
                          className={cn(
                            'rounded-md px-2 py-1 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                            line && line.discountAmount > 0 ? 'font-medium text-success' : 'text-muted-foreground'
                          )}
                          onClick={() => setDiscountFor(item.key)}
                        >
                          {line && line.discountAmount > 0 ? `-${money(line.discountAmount)}` : <Percent className="size-3.5" />}
                        </button>
                      </Td>
                      <Td className="text-right font-semibold tabular-nums">{line ? money(line.lineTotal) : '—'}</Td>
                      <Td className="w-10 text-right">
                        <Button size="icon" variant="ghost-danger" aria-label="Quitar línea" title="Quitar línea (Supr)" onClick={() => removeLine(index)}>
                          <Trash2 />
                        </Button>
                      </Td>
                    </Tr>
                  )
                })}
              </TBody>
            </Table>
          </div>
        </Card>
      </div>

      <aside className="flex w-72 shrink-0 flex-col gap-3 xl:w-80" aria-label="Resumen de cobro">
        <Card className="flex flex-col p-4">
          <div className="space-y-1.5 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">Subtotal</span>
              <span className="tabular-nums">{money(priced?.subtotal ?? 0)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Descuentos{saleDiscount ? ' (incluye venta)' : ''}</span>
              <span className={cn('tabular-nums', (priced?.discountTotal ?? 0) > 0 && 'font-medium text-success')}>
                {(priced?.discountTotal ?? 0) > 0 ? `-${money(priced!.discountTotal)}` : money(0)}
              </span>
            </div>
          </div>
          <div className="mt-3 rounded-lg bg-slate-900 px-4 py-3 text-white [container-type:inline-size]">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-300">Total a cobrar</div>
            {/* El total nunca se recorta: la letra se ajusta al ancho del panel según los caracteres del importe. */}
            <div
              className="mt-0.5 whitespace-nowrap font-bold leading-tight tabular-nums"
              style={{ fontSize: totalFontSize(money(total)) }}
              data-testid="pos-total"
            >
              {money(total)}
            </div>
          </div>
          {totals.error && (
            <div className="mt-3">
              <Alert>{totals.error}</Alert>
            </div>
          )}
          <Button size="xl" className="mt-3 w-full justify-between" onClick={openPayment} disabled={items.length === 0}>
            <span className="flex items-center gap-2">
              <Banknote /> Cobrar
            </span>
            <Kbd className="border-white/40 bg-white/15 text-white">F12</Kbd>
          </Button>
          <div className="mt-2 grid grid-cols-2 gap-2">
            <Button variant="outline" onClick={() => setDiscountFor('sale')} disabled={items.length === 0}>
              <Percent /> Descuento
            </Button>
            <Button variant="outline" onClick={() => void hold()} disabled={items.length === 0}>
              <Hand /> Apartar
            </Button>
            <Button
              variant="outline"
              onClick={() => setHeldOpen(true)}
              aria-label={heldCount > 0 ? `En espera: ${heldCount} ${heldCount === 1 ? 'venta apartada' : 'ventas apartadas'}` : 'En espera'}
            >
              <ListRestart /> En espera
              {heldCount > 0 && (
                <Badge tone="primary" className="px-1.5" aria-hidden data-testid="held-count">
                  {heldCount}
                </Badge>
              )}
            </Button>
            <Button variant="outline" className="text-destructive hover:text-destructive-strong" onClick={requestClear} disabled={items.length === 0}>
              <Ban /> Vaciar
            </Button>
          </div>
        </Card>

        <Card className="p-3">
          <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Atajos de teclado</div>
          <ul className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs text-slate-700">
            <Shortcut keys={['F2']} label="Buscar" />
            <Shortcut keys={['F12']} label="Cobrar" />
            <Shortcut keys={['F4']} label="Apartar" />
            <Shortcut keys={['F6']} label="En espera" />
            <Shortcut keys={['Supr']} label="Quitar línea" />
            <Shortcut keys={['↑', '↓']} label="Elegir línea" />
          </ul>
          <p className="mt-2 text-[11px] text-muted-foreground">Supr y ↑↓ actúan fuera del buscador.</p>
        </Card>

        <div className="mt-auto flex items-center gap-2 px-1 text-xs text-muted-foreground">
          <span className="size-2 rounded-full bg-success" aria-hidden />
          Caja #{register.data.id} · {register.data.openedByName} · {formatDateTime(register.data.openedAt)}
        </div>
      </aside>

      <QuantityDialog
        product={qtyFor?.product ?? null}
        initial={qtyFor?.initial ?? null}
        onClose={() => {
          setQtyFor(null)
          focusScan()
        }}
        onConfirm={onQtyConfirm}
      />
      <DiscountDialog
        open={discountFor !== null}
        title={discountFor === 'sale' ? 'Descuento a toda la venta' : 'Descuento de la línea'}
        current={discountFor === 'sale' ? saleDiscount : (items.find((i) => i.key === discountFor)?.discount ?? null)}
        onClose={() => {
          setDiscountFor(null)
          focusScan()
        }}
        onConfirm={(spec) => {
          if (discountFor === 'sale') setSaleDiscount(spec)
          else setItems((list) => list.map((i) => (i.key === discountFor ? { ...i, discount: spec } : i)))
          setDiscountFor(null)
          focusScan()
        }}
      />
      <PaymentDialog
        open={paying}
        total={total}
        canConfirmTransfers={can('payments.verify')}
        busy={busy}
        error={payError}
        onClose={() => {
          setPaying(false)
          focusScan()
        }}
        onSubmit={(payments) => void submitSale(payments)}
      />
      <AuthorizationDialog
        reason={authReason}
        busy={busy}
        error={authError}
        onClose={() => {
          setAuthReason(null)
          setPendingPayments(null)
          focusScan()
        }}
        onSubmit={(credentials) => pendingPayments && void submitSale(pendingPayments, credentials)}
      />
      <ConfirmDialog
        open={confirmClear}
        title="¿Vaciar el carrito?"
        description={`Se quitarán ${items.length} ${items.length === 1 ? 'línea' : 'líneas'} y los descuentos capturados. Esta acción no se puede deshacer.`}
        confirmLabel="Vaciar carrito"
        onCancel={() => {
          setConfirmClear(false)
          focusScan()
        }}
        onConfirm={() => {
          setConfirmClear(false)
          resetCart()
          focusScan()
        }}
      />
      <HeldSalesDialog
        open={heldOpen}
        onClose={() => {
          setHeldOpen(false)
          void loadHeldCount()
          focusScan()
        }}
        onResume={(h) => void resume(h)}
      />
      <SaleDoneDialog
        result={done}
        onClose={() => {
          setDone(null)
          focusScan()
        }}
      />
    </div>
  )
}

/**
 * Bloque 4A: tras confirmar una venta, aviso no bloqueante con los productos vendidos que quedaron en su
 * existencia mínima o por debajo (existencia vigente, sin lotes caducados; lo calcula Main).
 */
export function notifyLowStock(items: LowStockDto[]): void {
  if (items.length === 0) return
  const names = items.slice(0, 3).map((l) => `«${l.productName}» (${qty(l.stock, l.factor, l.baseUnit)} de mín. ${qty(l.minStock, l.factor, l.baseUnit)})`)
  const rest = items.length > 3 ? ` y ${items.length - 3} más` : ''
  toast.warning(items.length === 1 ? 'Producto en stock mínimo' : 'Productos en stock mínimo', {
    id: 'pos-low-stock',
    description: `${names.join(', ')}${rest}.`,
    duration: 8000
  })
}

/**
 * Tamaño del total a cobrar: 2.6rem como máximo y, si el importe es largo, lo que quepa en el ancho del
 * panel (unidad cqw del contenedor). 0.62 em es el ancho de una cifra tabular en negrita con holgura.
 */
export function totalFontSize(text: string): string {
  return `min(2.6rem, calc(100cqw / ${(text.length * 0.62).toFixed(2)}))`
}

function Shortcut({ keys, label }: { keys: string[]; label: string }) {
  return (
    <li className="flex items-center gap-1.5">
      <span className="flex shrink-0 gap-0.5">
        {keys.map((k) => (
          <Kbd key={k}>{k}</Kbd>
        ))}
      </span>
      <span className="truncate">{label}</span>
    </li>
  )
}

import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Ban, Hand, ListRestart, Percent, ShoppingCart, Trash2, Wallet } from 'lucide-react'
import type { DiscountSpec } from '@shared/pricing'
import type { PaymentsInput } from '@shared/schemas'
import type { HeldSaleDto, ProductDto } from '@shared/types'
import type { PageProps } from '@/app/Shell'
import { useSession } from '@/app/session'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { ProductPicker } from '@/components/ProductPicker'
import { Button } from '@/components/ui/button'
import { Alert, Badge, Card, EmptyRow, Table, TBody, Td, Th, THead, Tr } from '@/components/ui/primitives'
import { api, ApiError, call, errorMessage } from '@/lib/api'
import { useLoad } from '@/lib/hooks'
import { cn, formatDateTime, money, qty } from '@/lib/utils'
import { addToCart, computeTotals, isWeighted, newKey, qtyInCart, toLines, unitPriceOf, type CartItem } from './cart'
import { AuthorizationDialog, DiscountDialog, HeldSalesDialog, QuantityDialog, SaleDoneDialog } from './dialogs'
import { PaymentDialog } from './PaymentDialog'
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
      setDone({
        saleId: r.sale.id,
        folio: r.sale.folio ?? '',
        total: r.sale.total,
        change: r.change,
        pending: r.sale.hasPendingTransfer
      })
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
      if (e instanceof ApiError && e.code === 'NO_OPEN_REGISTER') void register.reload()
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

  if (register.loading && !register.data) return null
  if (register.error) return <Alert>{register.error}</Alert>
  if (!register.data) {
    return (
      <div className="mx-auto mt-16 max-w-md">
        <Card className="p-8 text-center">
          <Wallet className="mx-auto mb-3 size-10 text-muted-foreground" />
          <h2 className="text-lg font-semibold">No hay caja abierta</h2>
          <p className="mt-1 text-sm text-muted-foreground">Para vender se necesita una sesión de caja abierta.</p>
          <div className="mt-5 flex justify-center gap-2">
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
  return (
    <div className="flex h-full min-h-[560px] gap-4">
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <div className="flex items-center gap-3">
          <div className="flex-1">
            <ProductPicker inputRef={scanRef} autoFocus onPick={onPick} className="h-11 text-base" placeholder="Escanea o busca un producto (F2)" />
          </div>
          {heldSaleId !== null && <Badge tone="warning">Venta retomada</Badge>}
        </div>
        <Card className="min-h-0 flex-1 overflow-auto">
          <Table>
            <THead>
              <Tr>
                <Th>Producto</Th>
                <Th className="text-right">Cantidad</Th>
                <Th className="text-right">Precio</Th>
                <Th className="text-right">Descuento</Th>
                <Th className="text-right">Importe</Th>
                <Th />
              </Tr>
            </THead>
            <TBody>
              {items.length === 0 && (
                <EmptyRow colSpan={6}>
                  <ShoppingCart className="mx-auto mb-2 size-8 opacity-40" />
                  Escanea un código o busca por nombre para empezar.
                </EmptyRow>
              )}
              {items.map((item, index) => {
                const line = priced?.lines[index]
                return (
                  <Tr
                    key={item.key}
                    onClick={() => setSelected(index)}
                    className={cn('cursor-pointer', index === selected && 'bg-primary/10 hover:bg-primary/10')}
                  >
                    <Td>
                      <div className="font-medium">{item.product.name}</div>
                      <div className="text-xs text-muted-foreground">{item.product.primaryBarcode ?? item.product.internalCode}</div>
                    </Td>
                    <Td className="text-right">
                      <button
                        type="button"
                        className="rounded px-2 py-1 tabular-nums hover:bg-muted"
                        onClick={() => setQtyFor({ product: item.product, key: item.key, initial: item.qty })}
                      >
                        {qty(item.qty, item.product.factor, item.product.baseUnit)}
                      </button>
                    </Td>
                    <Td className="text-right tabular-nums">
                      <div>{money(unitPriceOf(item))}</div>
                      {item.product.wholesalePrice !== null && (
                        <button type="button" className="text-xs text-primary hover:underline" onClick={() => togglePriceType(item)}>
                          {item.priceType === 'wholesale' ? 'Mayoreo · usar normal' : 'Usar mayoreo'}
                        </button>
                      )}
                    </Td>
                    <Td className="text-right tabular-nums">
                      <button type="button" className="rounded px-2 py-1 hover:bg-muted" onClick={() => setDiscountFor(item.key)}>
                        {line && line.discountAmount > 0 ? `-${money(line.discountAmount)}` : <Percent className="size-3.5 opacity-50" />}
                      </button>
                    </Td>
                    <Td className="text-right font-medium tabular-nums">{line ? money(line.lineTotal) : '—'}</Td>
                    <Td className="w-10 text-right">
                      <Button size="icon" variant="ghost" aria-label="Quitar línea" onClick={() => removeLine(index)}>
                        <Trash2 />
                      </Button>
                    </Td>
                  </Tr>
                )
              })}
            </TBody>
          </Table>
        </Card>
        <div className="text-xs text-muted-foreground">
          F2 buscar · F12 cobrar · F4 apartar · F6 ventas en espera · Supr quitar línea · ↑↓ elegir línea (Supr y ↑↓ fuera del buscador)
        </div>
      </div>

      <div className="flex w-80 shrink-0 flex-col gap-3">
        <Card className="space-y-2 p-4">
          <div className="flex justify-between text-sm">
            <span className="text-muted-foreground">Subtotal</span>
            <span className="tabular-nums">{money(priced?.subtotal ?? 0)}</span>
          </div>
          <div className="flex justify-between text-sm">
            <span className="text-muted-foreground">Descuentos</span>
            <span className="tabular-nums">-{money(priced?.discountTotal ?? 0)}</span>
          </div>
          <div className="border-t pt-2">
            <div className="text-xs uppercase tracking-wide text-muted-foreground">Total</div>
            <div className="text-4xl font-bold tabular-nums">{money(total)}</div>
          </div>
          {totals.error && <Alert>{totals.error}</Alert>}
          <Button size="lg" className="h-14 w-full text-lg" onClick={openPayment} disabled={items.length === 0}>
            Cobrar (F12)
          </Button>
          <div className="grid grid-cols-2 gap-2">
            <Button variant="outline" onClick={() => setDiscountFor('sale')} disabled={items.length === 0}>
              <Percent /> Descuento
            </Button>
            <Button variant="outline" onClick={() => void hold()} disabled={items.length === 0}>
              <Hand /> Apartar
            </Button>
            <Button variant="outline" onClick={() => setHeldOpen(true)}>
              <ListRestart /> En espera
            </Button>
            <Button variant="outline" className="text-destructive" onClick={requestClear} disabled={items.length === 0}>
              <Ban /> Vaciar
            </Button>
          </div>
        </Card>
        <Card className="p-4 text-xs text-muted-foreground">
          <div className="font-medium text-foreground">Caja abierta</div>
          <div>
            {register.data.openedByName} · {formatDateTime(register.data.openedAt)}
          </div>
        </Card>
      </div>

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
      <HeldSalesDialog open={heldOpen} onClose={() => setHeldOpen(false)} onResume={(h) => void resume(h)} />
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

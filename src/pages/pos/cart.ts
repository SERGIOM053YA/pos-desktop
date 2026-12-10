import { priceCart, type DiscountSpec, type PricedCart } from '@shared/pricing'
import type { CartLineInput } from '@shared/schemas'
import type { ProductDto } from '@shared/types'

/** Línea del carrito en la interfaz. El precio real lo vuelve a calcular el Main Process al confirmar. */
export interface CartItem {
  key: number
  product: ProductDto
  /** Unidad base: piezas, gramos o mililitros. */
  qty: number
  priceType: 'retail' | 'wholesale'
  discount: DiscountSpec | null
}

let nextKey = 1
export const newKey = () => nextKey++

export function unitPriceOf(item: Pick<CartItem, 'product' | 'priceType'>): number {
  return item.priceType === 'wholesale' && item.product.wholesalePrice !== null ? item.product.wholesalePrice : item.product.salePrice
}

export function isWeighted(product: ProductDto): boolean {
  return product.factor !== 1
}

/**
 * Agrega un producto escaneado: si ya hay una línea por pieza, a precio normal y sin descuento,
 * suma la cantidad; si no, abre una línea nueva.
 */
export function addToCart(items: CartItem[], product: ProductDto, qty: number): { items: CartItem[]; index: number } {
  if (!isWeighted(product)) {
    const index = items.findIndex((i) => i.product.id === product.id && i.priceType === 'retail' && i.discount === null)
    if (index >= 0) {
      const copy = items.slice()
      copy[index] = { ...copy[index]!, qty: copy[index]!.qty + qty, product }
      return { items: copy, index }
    }
  }
  const items2 = [...items, { key: newKey(), product, qty, priceType: 'retail' as const, discount: null }]
  return { items: items2, index: items2.length - 1 }
}

export interface CartTotals {
  priced: PricedCart | null
  error: string | null
}

export function computeTotals(items: CartItem[], saleDiscount: DiscountSpec | null): CartTotals {
  if (items.length === 0) return { priced: null, error: null }
  try {
    return {
      priced: priceCart(
        items.map((i) => ({ qty: i.qty, unitPrice: unitPriceOf(i), factor: i.product.factor, discount: i.discount })),
        saleDiscount
      ),
      error: null
    }
  } catch (e) {
    return { priced: null, error: e instanceof Error ? e.message : 'Importe inválido' }
  }
}

export function toLines(items: CartItem[]): CartLineInput[] {
  return items.map((i) => ({ productId: i.product.id, qty: i.qty, priceType: i.priceType, discount: i.discount }))
}

/** Suma lo que el carrito ya pide de un producto (para avisar si no alcanza la existencia). */
export function qtyInCart(items: CartItem[], productId: number): number {
  return items.filter((i) => i.product.id === productId).reduce((s, i) => s + i.qty, 0)
}

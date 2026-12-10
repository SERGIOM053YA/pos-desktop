import type { PermissionKey } from '@shared/permissions'
import { MoneyError } from '@shared/money'
import { exceedsDiscountLimit, priceCart, type DiscountSpec, type PricedCart } from '@shared/pricing'
import type { ProductDto } from '@shared/types'
import type { Actor } from './access.service'
import type { ServiceContext } from './context'
import { validation } from './errors'
import type { SettingsService } from './settings.service'

export interface CartLine {
  productId: number
  qty: number
  priceType: 'retail' | 'wholesale'
  discount: DiscountSpec | null
}

export interface PricedSaleLine {
  input: CartLine
  product: ProductDto
  unitPrice: number
}

export interface PricedSale {
  lines: PricedSaleLine[]
  cart: PricedCart
}

/** Permisos que una venta necesita además de sales.create (RN-010, RN-023). */
export type SaleAuthorization = Extract<PermissionKey, 'sales.wholesale' | 'sales.discount_override'>

/**
 * Precios de venta (RF-004): el precio sale siempre del catálogo en el Main Process; la interfaz
 * solo indica tipo de precio y descuento. Aquí se decide qué autorizaciones requiere la venta.
 */
export class PricingService {
  constructor(
    private readonly ctx: ServiceContext,
    private readonly settings: SettingsService,
    /** Fecha local del negocio (la misma que usa InventoryService.today()). */
    private readonly today: () => string
  ) {}

  price(lines: CartLine[], saleDiscount: DiscountSpec | null): PricedSale {
    const today = this.today()
    const priced: PricedSaleLine[] = lines.map((line, index) => {
      const label = `Línea ${index + 1}`
      const product = this.ctx.repos.products.findDto(line.productId, today)
      if (!product) throw validation(`${label}: el producto no existe`)
      if (!product.isActive) throw validation(`${label}: «${product.name}» está inactivo y no puede venderse`)
      let unitPrice = product.salePrice
      if (line.priceType === 'wholesale') {
        if (product.wholesalePrice === null) throw validation(`${label}: «${product.name}» no tiene precio de mayoreo`)
        unitPrice = product.wholesalePrice
      }
      return { input: line, product, unitPrice }
    })
    try {
      const cart = priceCart(
        priced.map((l) => ({ qty: l.input.qty, unitPrice: l.unitPrice, factor: l.product.factor, discount: l.input.discount })),
        saleDiscount
      )
      return { lines: priced, cart }
    } catch (error) {
      if (error instanceof MoneyError) throw validation(error.message)
      throw error
    }
  }

  /** Límite de descuento del rol, en puntos base (RF-016). */
  discountLimit(actor: Actor): number {
    return this.settings.get('sales.discount_limit_bp')[actor.roleKey]
  }

  /**
   * Autorizaciones que faltan para que `actor` confirme la venta:
   * - mayoreo sin sales.wholesale;
   * - alguna línea con descuento total (propio + parte del de venta) sobre el límite del rol,
   *   sin sales.discount_override.
   */
  requiredAuthorizations(actor: Actor, sale: PricedSale): SaleAuthorization[] {
    const needs: SaleAuthorization[] = []
    const usesWholesale = sale.lines.some((l) => l.input.priceType === 'wholesale')
    if (usesWholesale && !actor.permissions.has('sales.wholesale')) needs.push('sales.wholesale')
    if (!actor.permissions.has('sales.discount_override')) {
      const limit = this.discountLimit(actor)
      const over = sale.cart.lines.some((l) => exceedsDiscountLimit(l.discountAmount, l.gross, limit))
      if (over) needs.push('sales.discount_override')
    }
    return needs
  }
}

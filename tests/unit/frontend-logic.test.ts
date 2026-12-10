import { describe, expect, it } from 'vitest'
import type { ProductDto } from '@shared/types'
import { checkIntervalMs, pingIntervalMs } from '../../src/app/idle'
import { DEFAULT_TIME_ZONE, formatDate, formatDateTime, getDisplayTimeZone, qty, setDisplayTimeZone } from '../../src/lib/utils'
import { addToCart, computeTotals, isWeighted, qtyInCart, toLines, unitPriceOf, type CartItem } from '../../src/pages/pos/cart'
import { clearCartAction, isEditableTarget, resolvePosShortcut } from '../../src/pages/pos/shortcuts'

const el = (tagName: string, isContentEditable = false) => ({ tagName, isContentEditable })
const body = el('BODY')
const withItems = { dialogOpen: false, hasItems: true }

describe('UX-001: atajos del POS respetan los campos editables', () => {
  it('detecta campos editables', () => {
    expect(isEditableTarget(el('INPUT'))).toBe(true)
    expect(isEditableTarget(el('textarea'))).toBe(true)
    expect(isEditableTarget(el('SELECT'))).toBe(true)
    expect(isEditableTarget(el('DIV', true))).toBe(true)
    expect(isEditableTarget(el('BUTTON'))).toBe(false)
    expect(isEditableTarget(body)).toBe(false)
    expect(isEditableTarget(null)).toBe(false)
    expect(isEditableTarget('INPUT')).toBe(false)
    expect(isEditableTarget({})).toBe(false)
  })

  it('Supr y flechas dentro del buscador no tocan el carrito', () => {
    for (const key of ['Delete', 'ArrowUp', 'ArrowDown']) {
      expect(resolvePosShortcut({ key, target: el('INPUT') }, withItems)).toBeNull()
      expect(resolvePosShortcut({ key, target: el('DIV', true) }, withItems)).toBeNull()
    }
  })

  it('fuera de campos de texto sí actúan sobre la línea seleccionada', () => {
    expect(resolvePosShortcut({ key: 'Delete', target: body }, withItems)).toBe('removeLine')
    expect(resolvePosShortcut({ key: 'ArrowDown', target: el('TR') }, withItems)).toBe('selectNext')
    expect(resolvePosShortcut({ key: 'ArrowUp', target: body }, withItems)).toBe('selectPrev')
    expect(resolvePosShortcut({ key: 'Delete', target: body }, { dialogOpen: false, hasItems: false })).toBeNull()
  })

  it('las teclas de función funcionan también desde el buscador, salvo con un diálogo abierto', () => {
    const input = el('INPUT')
    expect(resolvePosShortcut({ key: 'F2', target: input }, withItems)).toBe('focusSearch')
    expect(resolvePosShortcut({ key: 'F12', target: input }, withItems)).toBe('pay')
    expect(resolvePosShortcut({ key: 'F4', target: input }, withItems)).toBe('hold')
    expect(resolvePosShortcut({ key: 'F6', target: input }, { dialogOpen: false, hasItems: false })).toBe('openHeld')
    expect(resolvePosShortcut({ key: 'F12', target: body }, { dialogOpen: true, hasItems: true })).toBeNull()
    expect(resolvePosShortcut({ key: 'a', target: body }, withItems)).toBeNull()
  })
})

describe('UX-002: vaciar el carrito', () => {
  it('con artículos exige confirmación; vacío no', () => {
    expect(clearCartAction(3)).toBe('confirm')
    expect(clearCartAction(1)).toBe('confirm')
    expect(clearCartAction(0)).toBe('reset')
  })
})

describe('FE-002: frecuencia del vigilante de inactividad', () => {
  it('con 1 minuto de límite avisa cada 20 s (varias veces dentro del límite)', () => {
    expect(pingIntervalMs(1)).toBe(20_000)
    expect(pingIntervalMs(1) * 3).toBeLessThanOrEqual(60_000)
  })
  it('respeta los topes de 5 s y 30 s', () => {
    expect(pingIntervalMs(0)).toBe(5_000)
    expect(pingIntervalMs(30)).toBe(30_000)
    expect(pingIntervalMs(240)).toBe(30_000)
    for (const m of [1, 2, 5, 15, 30, 120]) expect(pingIntervalMs(m)).toBeLessThan(m * 60_000)
  })
  it('la verificación de sesión queda entre 15 s y 60 s', () => {
    expect(checkIntervalMs(1)).toBe(15_000)
    expect(checkIntervalMs(2)).toBe(30_000)
    expect(checkIntervalMs(30)).toBe(60_000)
  })
})

describe('FE-006: fechas en la zona horaria configurada', () => {
  const iso = '2026-12-10T18:00:00.000Z'
  it('usa Ciudad de México por defecto y cambia con la configuración', () => {
    setDisplayTimeZone(DEFAULT_TIME_ZONE)
    expect(formatDateTime(iso)).toMatch(/\b12:00\b/)
    expect(setDisplayTimeZone('America/Tijuana')).toBe('America/Tijuana')
    expect(formatDateTime(iso)).toMatch(/\b10:00\b/)
    expect(setDisplayTimeZone('America/Cancun')).toBe('America/Cancun')
    expect(formatDateTime(iso)).toMatch(/\b1:00\b/)
    setDisplayTimeZone(DEFAULT_TIME_ZONE)
  })
  it('una zona inválida o vacía se ignora y conserva la anterior', () => {
    setDisplayTimeZone('America/Tijuana')
    expect(setDisplayTimeZone('Marte/Base_Alfa')).toBe('America/Tijuana')
    expect(setDisplayTimeZone('')).toBe('America/Tijuana')
    expect(setDisplayTimeZone(null)).toBe('America/Tijuana')
    expect(getDisplayTimeZone()).toBe('America/Tijuana')
    setDisplayTimeZone(DEFAULT_TIME_ZONE)
  })
  it('formatos auxiliares', () => {
    expect(formatDateTime(null)).toBe('—')
    expect(formatDate('2026-12-31')).toBe('31/12/2026')
    expect(formatDate(null)).toBe('—')
    expect(qty(7, 1, 'piece')).toBe('7 pza')
    expect(qty(14650, 1000, 'g')).toBe('14.65 kg')
  })
})

describe('carrito del POS (src/pages/pos/cart.ts)', () => {
  const product = (over: Partial<ProductDto> = {}): ProductDto =>
    ({
      id: 1,
      internalCode: 'P-000001',
      name: 'Refresco',
      description: null,
      categoryId: null,
      categoryName: null,
      unitId: 1,
      unitCode: 'pza',
      unitName: 'Pieza',
      baseUnit: 'piece',
      factor: 1,
      purchasePriceRef: null,
      wholesalePrice: 1500,
      salePrice: 2000,
      minStock: 0,
      isPerishable: false,
      isActive: true,
      stock: 10,
      primaryBarcode: null,
      createdAt: '',
      updatedAt: '',
      ...over
    }) as ProductDto

  it('suma piezas iguales en la misma línea y abre línea nueva para granel', () => {
    let r = addToCart([], product(), 1)
    r = addToCart(r.items, product(), 2)
    expect(r.items).toHaveLength(1)
    expect(r.items[0]!.qty).toBe(3)
    const kg = product({ id: 2, factor: 1000, baseUnit: 'g' })
    expect(isWeighted(kg)).toBe(true)
    r = addToCart(r.items, kg, 500)
    r = addToCart(r.items, kg, 250)
    expect(r.items).toHaveLength(3)
    expect(r.index).toBe(2)
    expect(qtyInCart(r.items, 2)).toBe(750)
  })

  it('precio por tipo, totales y líneas para el Main Process', () => {
    const items: CartItem[] = addToCart([], product(), 2).items
    expect(unitPriceOf(items[0]!)).toBe(2000)
    const wholesale = { ...items[0]!, priceType: 'wholesale' as const }
    expect(unitPriceOf(wholesale)).toBe(1500)
    expect(unitPriceOf({ ...wholesale, product: product({ wholesalePrice: null }) })).toBe(2000)
    expect(computeTotals([], null)).toEqual({ priced: null, error: null })
    expect(computeTotals(items, null).priced?.total).toBe(4000)
    expect(computeTotals(items, { kind: 'amount', value: 999_999 }).error).not.toBeNull()
    expect(toLines(items)).toEqual([{ productId: 1, qty: 2, priceType: 'retail', discount: null }])
  })
})

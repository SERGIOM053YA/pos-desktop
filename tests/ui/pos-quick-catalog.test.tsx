// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionProvider } from '@/app/session'
import { PosPage } from '@/pages/pos/PosPage'
import { installFakeApi, product, SESSION } from './fake-api'

/** Catálogo rápido por categorías del punto de venta (rediseño, pieza 3). */

const REFRESCO = product({ id: 1, name: 'Refresco cola', categoryId: 1, categoryName: 'Bebidas' })
const GALLETAS = product({ id: 2, name: 'Galletas avena', internalCode: 'P-000002', primaryBarcode: '222', categoryId: 2, categoryName: 'Abarrotes', salePrice: 1550 })
const AGOTADO = product({ id: 3, name: 'Agua mineral', internalCode: 'P-000003', primaryBarcode: '333', categoryId: 1, stock: 0 })
const BY_CODE: Record<string, ReturnType<typeof product>> = { '111': REFRESCO, '222': GALLETAS }

let api: ReturnType<typeof installFakeApi>

beforeEach(() => {
  window.localStorage.clear()
  api = installFakeApi({
    'catalog.categories': () => [
      { id: 1, name: 'Bebidas', isActive: true },
      { id: 2, name: 'Abarrotes', isActive: true },
      { id: 9, name: 'Descontinuados', isActive: false }
    ],
    'products.search': (input) => {
      if ((window as unknown as { __failSearch?: boolean }).__failSearch) throw new Error('sin conexión')
      const { query, categoryId } = input as { query: string; categoryId: number | null }
      if (query) return { items: [], total: 0 }
      const all = [REFRESCO, GALLETAS, AGOTADO]
      const items = categoryId ? all.filter((p) => p.categoryId === categoryId) : all
      return { items, total: items.length }
    },
    'products.findByCode': (input) => BY_CODE[(input as { code: string }).code] ?? null,
    'sales.held': () => [{ id: 7 }, { id: 8 }]
  })
})
afterEach(() => {
  ;(window as unknown as { __failSearch?: boolean }).__failSearch = false
  cleanup()
  vi.restoreAllMocks()
})

async function renderPos() {
  render(
    <SessionProvider initial={SESSION}>
      <PosPage navigate={() => {}} />
    </SessionProvider>
  )
  return (await screen.findByPlaceholderText('Escanea o busca un producto (F2)')) as HTMLInputElement
}

const cart = () => screen.getByRole('table', { name: 'Carrito de la venta' })
const cartNames = () =>
  within(cart())
    .queryAllByText(/^(Refresco cola|Galletas avena|Agua mineral)$/)
    .map((n) => n.textContent)
const catalogButton = (name: RegExp) => screen.findByRole('button', { name })
const searchCalls = () => api.calls.filter((c) => c.path === 'products.search')

describe('PosPage: catálogo rápido por categorías', () => {
  it('muestra solo categorías activas y filtra la grilla por categoría con una consulta por cambio', async () => {
    await renderPos()
    const group = await screen.findByRole('group', { name: 'Categorías del catálogo rápido' })
    const pills = within(group).getAllByRole('button').map((b) => b.textContent)
    expect(pills).toEqual(['Todos', 'Bebidas', 'Abarrotes'])
    expect(within(group).getByRole('button', { name: 'Todos' }).getAttribute('aria-pressed')).toBe('true')

    await catalogButton(/^Agregar Galletas avena al carrito/)
    expect(screen.getByText('Sin existencia')).toBeTruthy()
    const before = searchCalls().length

    fireEvent.click(within(group).getByRole('button', { name: 'Bebidas' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Agregar Galletas avena/ })).toBeNull())
    expect(screen.getByRole('button', { name: /^Agregar Refresco cola al carrito, \$20\.00/ })).toBeTruthy()
    expect(within(group).getByRole('button', { name: 'Bebidas' }).getAttribute('aria-pressed')).toBe('true')
    expect(searchCalls().length).toBe(before + 1)
    expect(searchCalls().at(-1)!.input).toMatchObject({ query: '', categoryId: 1 })
  })

  it('un clic agrega al carrito sin robar el foco del escáner, y Supr en el buscador no borra líneas', async () => {
    const input = await renderPos()
    const refresco = await catalogButton(/^Agregar Refresco cola al carrito/)

    // La tarjeta evita tomar el foco al presionarla: el escáner sigue escribiendo en el buscador.
    expect(fireEvent.mouseDown(refresco)).toBe(false)
    fireEvent.click(refresco)
    fireEvent.click(await catalogButton(/^Agregar Galletas avena al carrito/))
    expect(cartNames()).toEqual(['Refresco cola', 'Galletas avena'])
    await waitFor(() => expect(document.activeElement).toBe(input))

    // UX-001 intacto: Supr y flechas dentro del buscador no tocan el carrito.
    fireEvent.keyDown(input, { key: 'Delete' })
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(cartNames()).toEqual(['Refresco cola', 'Galletas avena'])

    // El escáner sigue funcionando: el mismo producto suma cantidad en su línea.
    fireEvent.change(input, { target: { value: '111' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(within(cart()).getByRole('button', { name: 'Cambiar cantidad de Refresco cola' }).textContent).toBe('2 pza'))
    expect(cartNames()).toEqual(['Refresco cola', 'Galletas avena'])

    // Fuera del buscador, Supr quita la línea seleccionada (la última tocada: Refresco).
    input.blur()
    act(() => {
      fireEvent.keyDown(document.body, { key: 'Delete' })
    })
    expect(cartNames()).toEqual(['Galletas avena'])
  })

  it('se puede ocultar para quien solo usa escáner; la preferencia se recuerda y no consulta productos', async () => {
    await renderPos()
    await catalogButton(/^Agregar Refresco cola/)
    fireEvent.click(screen.getByRole('button', { name: 'Ocultar catálogo rápido' }))
    expect(screen.queryByRole('button', { name: /^Agregar Refresco cola/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Mostrar catálogo rápido' }).getAttribute('aria-expanded')).toBe('false')
    expect(window.localStorage.getItem('pos.quickCatalog.collapsed')).toBe('1')

    cleanup()
    const calls = searchCalls().length
    await renderPos()
    expect(await screen.findByRole('button', { name: 'Mostrar catálogo rápido' })).toBeTruthy()
    expect(searchCalls().length).toBe(calls)
  })

  it('sin permiso de consultar productos no se muestra el catálogo', async () => {
    render(
      <SessionProvider initial={{ ...SESSION, permissions: ['sales.create', 'cash.open'] }}>
        <PosPage navigate={() => {}} />
      </SessionProvider>
    )
    await screen.findByPlaceholderText('Escanea o busca un producto (F2)')
    expect(screen.queryByTestId('quick-catalog')).toBeNull()
  })

  it('el botón En espera muestra cuántas ventas hay apartadas', async () => {
    await renderPos()
    const held = await screen.findByRole('button', { name: 'En espera: 2 ventas apartadas' })
    expect(within(held).getByTestId('held-count').textContent).toBe('2')
  })

  it('tras apartar una venta vuelve a consultar la grilla para no mostrar existencias viejas', async () => {
    await renderPos()
    fireEvent.click(await catalogButton(/^Agregar Refresco cola/))
    const before = searchCalls().length
    fireEvent.click(screen.getByRole('button', { name: /Apartar/ }))
    await waitFor(() => expect(api.calls.some((c) => c.path === 'sales.hold')).toBe(true))
    await waitFor(() => expect(searchCalls().length).toBe(before + 1))
    // Al refrescar no se vacía la grilla.
    expect(screen.getByRole('button', { name: /^Agregar Refresco cola/ })).toBeTruthy()
  })

  it('si falla solo el refresco de existencias, la grilla se conserva', async () => {
    await renderPos()
    fireEvent.click(await catalogButton(/^Agregar Refresco cola/))
    const before = searchCalls().length
    ;(window as unknown as { __failSearch?: boolean }).__failSearch = true
    fireEvent.click(screen.getByRole('button', { name: /Apartar/ }))
    await waitFor(() => expect(searchCalls().length).toBe(before + 1))
    await new Promise((r) => setTimeout(r, 0))
    expect(screen.getByRole('button', { name: /^Agregar Refresco cola/ })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    ;(window as unknown as { __failSearch?: boolean }).__failSearch = false
  })

  it('la rueda vertical desplaza las categorías en horizontal cuando no caben', async () => {
    await renderPos()
    const pills = await screen.findByRole('group', { name: 'Categorías del catálogo rápido' })
    Object.defineProperty(pills, 'scrollWidth', { configurable: true, value: 500 })
    Object.defineProperty(pills, 'clientWidth', { configurable: true, value: 200 })
    fireEvent.wheel(pills, { deltaY: 120 })
    expect(pills.scrollLeft).toBe(120)
  })

  it('la grilla es una sola parada de Tab y se recorre con flechas, Inicio y Fin', async () => {
    await renderPos()
    const first = await catalogButton(/^Agregar Refresco cola/)
    const cards = within(screen.getByRole("region", { name: "Productos del catálogo rápido" })).getAllByRole("button") as [HTMLElement, HTMLElement, HTMLElement]
    expect(cards.map((c) => c.tabIndex)).toEqual([0, -1, -1])
    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(cards[1])
    expect(cards.map((c) => c.tabIndex)).toEqual([-1, 0, -1])
    fireEvent.keyDown(cards[1], { key: 'End' })
    expect(document.activeElement).toBe(cards[2])
    fireEvent.keyDown(cards[2], { key: 'ArrowRight' })
    expect(document.activeElement).toBe(cards[2])
    fireEvent.keyDown(cards[2], { key: 'Home' })
    expect(document.activeElement).toBe(cards[0])
    fireEvent.keyDown(cards[0], { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(cards[0])
  })
})

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionProvider } from '@/app/session'
import { PosPage } from '@/pages/pos/PosPage'
import { installFakeApi, product, SESSION } from './fake-api'

/** UX-001, FE-004 y UX-002 probados como conducta real del componente (jsdom). */

const PRODUCTS: Record<string, ReturnType<typeof product>> = {
  '111': product({ id: 1, name: 'Refresco cola' }),
  '222': product({ id: 2, name: 'Galletas avena', internalCode: 'P-000002' })
}

beforeEach(() => {
  installFakeApi({ 'products.findByCode': (input) => PRODUCTS[(input as { code: string }).code] ?? null })
})
afterEach(() => {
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

async function scan(input: HTMLInputElement, code: string, expectName: string) {
  fireEvent.change(input, { target: { value: code } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await screen.findByText(expectName)
}

const cartNames = () => screen.queryAllByText(/^(Refresco cola|Galletas avena)$/).map((n) => n.textContent)

describe('PosPage: atajos (UX-001)', () => {
  it('Supr dentro del buscador NO borra líneas del carrito; fuera del buscador sí', async () => {
    const input = await renderPos()
    await scan(input, '111', 'Refresco cola')
    await scan(input, '222', 'Galletas avena')
    expect(cartNames()).toEqual(['Refresco cola', 'Galletas avena'])

    fireEvent.keyDown(input, { key: 'Delete' })
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(cartNames()).toEqual(['Refresco cola', 'Galletas avena'])

    // Con el foco fuera de campos de texto, Supr quita la línea seleccionada (la última agregada).
    input.blur()
    act(() => {
      fireEvent.keyDown(document.body, { key: 'Delete' })
    })
    expect(cartNames()).toEqual(['Refresco cola'])
  })

  it('las flechas fuera del buscador cambian la línea seleccionada', async () => {
    const input = await renderPos()
    await scan(input, '111', 'Refresco cola')
    await scan(input, '222', 'Galletas avena')
    input.blur()
    act(() => {
      fireEvent.keyDown(document.body, { key: 'ArrowUp' })
    })
    act(() => {
      fireEvent.keyDown(document.body, { key: 'Delete' })
    })
    expect(cartNames()).toEqual(['Galletas avena'])
  })
})

describe('PosPage: listener de teclado (FE-004)', () => {
  it('registra keydown en window una sola vez aunque el componente se vuelva a renderizar', async () => {
    const add = vi.spyOn(window, 'addEventListener')
    const remove = vi.spyOn(window, 'removeEventListener')
    const input = await renderPos()
    const keydownAdds = () => add.mock.calls.filter(([type]) => type === 'keydown').length
    const keydownRemoves = () => remove.mock.calls.filter(([type]) => type === 'keydown').length
    const baseline = keydownAdds()
    const removesBaseline = keydownRemoves()
    await scan(input, '111', 'Refresco cola')
    await scan(input, '222', 'Galletas avena')
    fireEvent.change(input, { target: { value: 'x' } })
    expect(keydownAdds()).toBe(baseline)
    expect(keydownRemoves()).toBe(removesBaseline)
  })
})

describe('PosPage: Vaciar pide confirmación (UX-002)', () => {
  it('Cancelar conserva el carrito; confirmar lo vacía', async () => {
    const input = await renderPos()
    await scan(input, '111', 'Refresco cola')

    fireEvent.click(screen.getByRole('button', { name: /Vaciar/ }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: '¿Vaciar el carrito?' })).toBeTruthy()
    expect(cartNames()).toEqual(['Refresco cola'])

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancelar' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(cartNames()).toEqual(['Refresco cola'])

    fireEvent.click(screen.getByRole('button', { name: /Vaciar/ }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Vaciar carrito' }))
    await waitFor(() => expect(cartNames()).toEqual([]))
    expect(screen.getByText(/Escanea un código o busca por nombre/)).toBeTruthy()
  })

  it('con el diálogo de confirmación abierto, Supr no borra líneas', async () => {
    const input = await renderPos()
    await scan(input, '111', 'Refresco cola')
    fireEvent.click(screen.getByRole('button', { name: /Vaciar/ }))
    await screen.findByRole('dialog')
    act(() => {
      fireEvent.keyDown(document.body, { key: 'Delete' })
    })
    expect(cartNames()).toEqual(['Refresco cola'])
  })
})

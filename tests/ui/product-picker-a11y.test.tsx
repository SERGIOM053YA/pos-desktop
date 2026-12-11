// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ProductPicker } from '@/components/ProductPicker'
import { installFakeApi, product } from './fake-api'

/** El buscador expone el patrón combobox/listbox completo (hallazgo de accesibilidad, ronda 1). */
afterEach(cleanup)

describe('ProductPicker: combobox accesible', () => {
  it('enlaza la lista con aria-controls y anuncia la opción resaltada con aria-activedescendant', async () => {
    installFakeApi({
      'products.search': () => ({
        items: [product({ id: 1, name: 'Refresco cola' }), product({ id: 2, name: 'Refresco limón', internalCode: 'P-2', primaryBarcode: '2' })],
        total: 2
      })
    })
    render(<ProductPicker onPick={() => {}} />)
    const input = screen.getByRole('combobox')
    expect(input.getAttribute('aria-controls')).toBeNull()
    expect(input.getAttribute('aria-activedescendant')).toBeNull()

    fireEvent.change(input, { target: { value: 'refr' } })
    const listbox = await screen.findByRole('listbox')
    await waitFor(() => expect(input.getAttribute('aria-expanded')).toBe('true'))
    expect(input.getAttribute('aria-controls')).toBe(listbox.id)
    const options = screen.getAllByRole('option')
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0]!.id)

    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(input.getAttribute("aria-activedescendant")).toBe(options[1]!.id)
    expect(options[1]!.getAttribute('aria-selected')).toBe('true')
    expect(options.every((o) => o.tabIndex === -1)).toBe(true)
  })
})

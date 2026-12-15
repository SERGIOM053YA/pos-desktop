// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { toast } from 'sonner'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PermissionKey } from '@shared/permissions'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { renderTicketBody } from '@shared/ticket-html'
import type { LowStockDto, TicketData } from '@shared/types'
import { SessionProvider } from '@/app/session'
import { Shell } from '@/app/Shell'
import { StockAlertsContext } from '@/app/stock-alerts'
import { ProductThumb } from '@/components/ProductThumb'
import { previewPaper, TicketPreview } from '@/components/TicketPreview'
import { DashboardPage } from '@/pages/DashboardPage'
import { ProductEditor } from '@/pages/catalog/ProductEditor'
import { ProductsPage } from '@/pages/catalog/ProductsPage'
import { PosPage } from '@/pages/pos/PosPage'
import { SettingsPage } from '@/pages/settings/SettingsPage'
import { installFakeApi, product, SESSION } from './fake-api'

/** Bloque 4A en la interfaz: imágenes, exportar Excel, papel del ticket y alertas de stock mínimo. */

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const IMG = '0f8fad5b-d9cb-469f-a165-70867728950e.png'
const LOW: LowStockDto[] = [
  { productId: 1, productName: 'Refresco cola', internalCode: 'P-000001', stock: 2, minStock: 5, factor: 1, baseUnit: 'piece' },
  { productId: 2, productName: 'Jamón', internalCode: 'P-000002', stock: 0, minStock: 500, factor: 1000, baseUnit: 'g' }
]
const withSession = (ui: React.ReactNode, permissions: PermissionKey[] = SESSION.permissions) => (
  <SessionProvider initial={{ ...SESSION, permissions }}>{ui}</SessionProvider>
)

describe('ProductThumb', () => {
  it('con imagen usa pos-media://product/<archivo>; sin imagen o con nombre inválido, marcador', () => {
    const { rerender } = render(<ProductThumb imagePath={IMG} name="Refresco" />)
    const img = screen.getByRole('img', { name: 'Imagen de Refresco' }) as HTMLImageElement
    expect(img.getAttribute('src')).toBe(`pos-media://product/${IMG}`)
    expect(screen.getByTestId('product-thumb').dataset.hasImage).toBe('true')
    // Si el archivo ya no existe (respaldo restaurado), cae al marcador.
    fireEvent.error(img)
    expect(screen.queryByRole('img')).toBeNull()
    expect(screen.getByTestId('product-thumb').dataset.hasImage).toBe('false')
    rerender(<ProductThumb imagePath={null} name="Refresco" />)
    expect(screen.getByTestId('product-thumb').dataset.hasImage).toBe('false')
    rerender(<ProductThumb imagePath="../../pos_database.sqlite" name="Refresco" />)
    expect(screen.queryByRole('img')).toBeNull()
  })
})

describe('ProductsPage: miniaturas y Exportar Excel', () => {
  const page = () =>
    render(
      withSession(<ProductsPage navigate={() => {}} />, [...SESSION.permissions, 'products.manage'])
    )

  it('lista con miniatura por producto', async () => {
    installFakeApi({
      'products.search': () => ({ items: [product({ imagePath: IMG }), product({ id: 2, name: 'Galletas', imagePath: null })], total: 2 })
    })
    page()
    await screen.findByText('Galletas')
    const thumbs = screen.getAllByTestId('product-thumb')
    expect(thumbs.map((t) => t.dataset.hasImage)).toEqual(['true', 'false'])
  })

  it('éxito, cancelación y error muestran su aviso', async () => {
    const success = vi.spyOn(toast, 'success')
    const info = vi.spyOn(toast, 'info')
    const error = vi.spyOn(toast, 'error')
    let outcome: () => unknown = () => 'C:\\Users\\x\\Documents\\catalogo.xlsx'
    const { calls } = installFakeApi({ 'products.exportExcel': () => outcome() })
    page()
    const button = await screen.findByRole('button', { name: /Exportar Excel/ })
    fireEvent.click(button)
    await waitFor(() => expect(success).toHaveBeenCalledWith('Catálogo exportado a Excel', { description: 'C:\\Users\\x\\Documents\\catalogo.xlsx' }))
    outcome = () => null
    fireEvent.click(button)
    await waitFor(() => expect(info).toHaveBeenCalledWith('Exportación cancelada'))
    outcome = () => {
      throw new Error('Disco lleno')
    }
    fireEvent.click(button)
    await waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining('Disco lleno')))
    expect(calls.filter((c) => c.path === 'products.exportExcel')).toHaveLength(3)
  })
})

describe('ProductEditor: imagen del producto', () => {
  const units = () => [{ id: 1, code: 'pza', name: 'Pieza', baseUnit: 'piece', factor: 1 }]

  it('alta: elegir prepara la imagen, se muestra la vista previa y se envía al registrar', async () => {
    const { calls } = installFakeApi({
      'catalog.units': units,
      'catalog.categories': () => [],
      'products.pickImage': () => ({ fileName: IMG, product: null }),
      'products.create': () => ({ id: 9 })
    })
    const onClose = vi.fn()
    render(withSession(<ProductEditor productId={null} onClose={onClose} />, [...SESSION.permissions, 'products.manage', 'prices.manage']))
    fireEvent.click(await screen.findByRole('button', { name: /Seleccionar imagen/ }))
    await screen.findByRole('button', { name: /Cambiar imagen/ })
    expect(screen.getByRole('img').getAttribute('src')).toBe(`pos-media://product/${IMG}`)
    expect(calls.find((c) => c.path === 'products.pickImage')!.input).toEqual({ productId: null })
    fireEvent.change(screen.getAllByRole('textbox')[0]!, { target: { value: 'Jabón' } })
    fireEvent.change(screen.getAllByPlaceholderText('0.00')[0]!, {
      target: { value: '25' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Registrar' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true))
    expect(calls.find((c) => c.path === 'products.create')!.input).toMatchObject({ imageFileName: IMG })
    // Ya pertenece al producto: al cerrar no se descarta.
    cleanup()
    expect(calls.some((c) => c.path === 'products.discardImage')).toBe(false)
  })

  it('alta cancelada: la imagen preparada se descarta; quitarla antes también la descarta', async () => {
    const second = '1b4e28ba-2fa1-41d2-883f-0016d3cca427.webp'
    let next = IMG
    const { calls } = installFakeApi({
      'catalog.units': units,
      'catalog.categories': () => [],
      'products.pickImage': () => ({ fileName: next, product: null })
    })
    const onClose = vi.fn()
    const view = render(withSession(<ProductEditor productId={null} onClose={onClose} />, [...SESSION.permissions, 'products.manage']))
    fireEvent.click(await screen.findByRole('button', { name: /Seleccionar imagen/ }))
    await screen.findByRole('button', { name: /Cambiar imagen/ })
    next = second
    fireEvent.click(screen.getByRole('button', { name: /Cambiar imagen/ }))
    await waitFor(() => expect(screen.getByRole('img').getAttribute('src')).toBe(`pos-media://product/${second}`))
    // Reemplazar descarta la anterior.
    expect(calls.filter((c) => c.path === 'products.discardImage').map((c) => c.input)).toEqual([{ fileName: IMG }])
    fireEvent.click(screen.getByRole('button', { name: /Quitar imagen/ }))
    expect(calls.filter((c) => c.path === 'products.discardImage').map((c) => c.input)).toEqual([{ fileName: IMG }, { fileName: second }])
    expect(screen.queryByRole('img')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Seleccionar imagen/ }))
    await screen.findByRole('button', { name: /Cambiar imagen/ })
    view.unmount()
    expect(calls.filter((c) => c.path === 'products.discardImage')).toHaveLength(3)
  })

  it('edición: elegir y quitar actúan sobre el producto; sin products.manage no hay botones', async () => {
    const detail = (imagePath: string | null) => ({
      ...product({ imagePath, purchasePriceRef: 0 }),
      barcodes: [],
      hasMovements: false
    })
    const { calls } = installFakeApi({
      'catalog.units': units,
      'catalog.categories': () => [],
      'products.get': () => detail(null),
      'products.pickImage': () => ({ fileName: IMG, product: detail(IMG) }),
      'products.removeImage': () => detail(null)
    })
    const success = vi.spyOn(toast, 'success')
    const onClose = vi.fn()
    render(withSession(<ProductEditor productId={1} onClose={onClose} />, [...SESSION.permissions, 'products.manage']))
    fireEvent.click(await screen.findByRole('button', { name: /Seleccionar imagen/ }))
    await screen.findByRole('button', { name: /Quitar imagen/ })
    expect(calls.find((c) => c.path === 'products.pickImage')!.input).toEqual({ productId: 1 })
    expect(success).toHaveBeenCalledWith('Imagen actualizada')
    // Quitar pide confirmación; cancelar no llama a Main.
    fireEvent.click(screen.getByRole('button', { name: /Quitar imagen/ }))
    expect(await screen.findByRole('dialog', { name: '¿Quitar la imagen del producto?' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '¿Quitar la imagen del producto?' })).toBeNull())
    expect(calls.some((c) => c.path === 'products.removeImage')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: /Quitar imagen/ }))
    const confirm = await screen.findByRole('dialog', { name: '¿Quitar la imagen del producto?' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Quitar imagen' }))
    await screen.findByRole('button', { name: /Seleccionar imagen/ })
    expect(calls.find((c) => c.path === 'products.removeImage')!.input).toEqual({ productId: 1 })
    cleanup()

    installFakeApi({ 'catalog.units': units, 'catalog.categories': () => [], 'products.get': () => detail(IMG) })
    render(withSession(<ProductEditor productId={1} onClose={() => {}} />, SESSION.permissions))
    await screen.findByTestId('product-image-section')
    await waitFor(() => expect(screen.getByRole('img').getAttribute('src')).toBe(`pos-media://product/${IMG}`))
    expect(screen.queryByRole('button', { name: /imagen/i })).toBeNull()
  })

  it('error al elegir (imagen inválida) se informa sin romper el formulario', async () => {
    installFakeApi({
      'catalog.units': units,
      'catalog.categories': () => [],
      'products.pickImage': () => {
        throw new Error('El contenido de la imagen no coincide con su extensión')
      }
    })
    const error = vi.spyOn(toast, 'error')
    render(withSession(<ProductEditor productId={null} onClose={() => {}} />, [...SESSION.permissions, 'products.manage']))
    fireEvent.click(await screen.findByRole('button', { name: /Seleccionar imagen/ }))
    await waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining('no coincide con su extensión')))
    expect(screen.getByRole('button', { name: /Seleccionar imagen/ })).toBeTruthy()
  })
})

describe('SettingsPage: Tamaño de papel del ticket', () => {
  it('ofrece 58 mm, 80 mm y Carta y guarda papel y ancho juntos', async () => {
    const { calls } = installFakeApi({
      'settings.get': () => ({ ...DEFAULT_SETTINGS }),
      'settings.update': (input) => input,
      'tickets.printers': () => []
    })
    render(withSession(<SettingsPage navigate={() => {}} />, [...SESSION.permissions, 'settings.manage']))
    const select = (await screen.findByLabelText('Tamaño de papel del ticket')) as HTMLSelectElement
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
      ['58mm', '58 mm'],
      ['80mm', '80 mm'],
      ['letter', 'Carta']
    ])
    expect(select.value).toBe('80mm')
    expect(screen.queryByText('Ancho del ticket')).toBeNull()
    fireEvent.change(select, { target: { value: 'letter' } })
    fireEvent.click(screen.getByRole('button', { name: /Guardar/ }))
    await waitFor(() => expect(calls.some((c) => c.path === 'settings.update')).toBe(true))
    expect(calls.find((c) => c.path === 'settings.update')!.input).toMatchObject({ 'ticket.paper_size': 'letter', 'ticket.width_mm': 80 })
    fireEvent.change(select, { target: { value: '58mm' } })
    fireEvent.click(screen.getByRole('button', { name: /Guardar/ }))
    await waitFor(() => expect(calls.filter((c) => c.path === 'settings.update')).toHaveLength(2))
    expect(calls.filter((c) => c.path === 'settings.update')[1]!.input).toMatchObject({ 'ticket.paper_size': '58mm', 'ticket.width_mm': 58 })
  })
})

describe('TicketPreview por papel', () => {
  const base = {
    folio: 'V-1',
    dateText: 'hoy',
    cashier: 'Ana',
    widthMm: 80,
    isReprint: false,
    status: 'completed',
    business: { name: 'Tienda', address: null, phone: null, taxId: null, footer: null },
    lines: [],
    subtotal: 0,
    discountTotal: 0,
    total: 0,
    payments: [],
    cashReceived: null,
    change: 0,
    balanceDue: 0
  } as unknown as TicketData

  it('el ancho inicial sigue el papel del HTML', () => {
    for (const [paper, width] of [
      ['58mm', '48mm'],
      ['80mm', '72mm'],
      ['letter', '190mm']
    ] as const) {
      const html = renderTicketBody({ ...base, paperSize: paper })
      expect(previewPaper(html)).toBe(paper)
      const { container, unmount } = render(<TicketPreview html={html} />)
      const frame = container.querySelector('iframe')!
      expect(frame.dataset.paper).toBe(paper)
      expect(frame.style.width).toBe(width)
      unmount()
    }
    expect(previewPaper('<div class="pos-ticket">sin papel</div>')).toBe('80mm')
  })
})

describe('alertas de stock mínimo en la interfaz', () => {
  const ADMIN: PermissionKey[] = [...SESSION.permissions, 'inventory.view']

  it('Shell: con inventory.view muestra el contador y al pulsarlo abre Inventario › Alertas', async () => {
    const { calls } = installFakeApi({
      'inventory.lowStock': () => ({ today: '2026-12-10', count: 2, items: LOW }),
      'inventory.alerts': () => ({ today: '2026-12-10', expiryAlertDays: 7, lowStock: LOW, expiringSoon: [], expired: [], depleted: [] })
    })
    render(withSession(<Shell />, ADMIN))
    const badge = await screen.findByTestId('low-stock-badge')
    expect(badge.dataset.count).toBe('2')
    expect(badge.getAttribute('aria-label')).toBe('2 productos en stock mínimo o por debajo. Ir a Inventario')
    fireEvent.click(badge)
    expect(await screen.findByRole('heading', { name: 'Inventario y lotes' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Alertas' }).getAttribute('aria-pressed')).toBe('true')
    expect(calls.filter((c) => c.path === 'inventory.lowStock').length).toBeGreaterThanOrEqual(1)
  })

  it('Shell: con solo products.view muestra el contador y lleva a Productos', async () => {
    const { calls } = installFakeApi({ 'inventory.lowStock': () => ({ today: '2026-12-10', count: 1, items: LOW.slice(0, 1) }) })
    render(withSession(<Shell />, SESSION.permissions))
    const badge = await screen.findByTestId('low-stock-badge')
    expect(badge.getAttribute('aria-label')).toBe('1 producto en stock mínimo o por debajo. Ir a Productos')
    fireEvent.click(badge)
    expect(await screen.findByRole('heading', { name: 'Productos' })).toBeTruthy()
    // Llega filtrado a stock mínimo, y el filtro se puede quitar.
    const only = screen.getByRole('checkbox', { name: 'Solo stock mínimo' }) as HTMLInputElement
    expect(only.checked).toBe(true)
    await waitFor(() => expect(calls.some((c) => c.path === 'products.search' && (c.input as { lowStockOnly?: boolean }).lowStockOnly === true)).toBe(true))
    fireEvent.click(only)
    await waitFor(() => expect((calls.filter((c) => c.path === 'products.search').at(-1)!.input as { lowStockOnly?: boolean }).lowStockOnly).toBe(false))
  })

  it('Shell: sin inventory.view ni products.view no consulta ni muestra el contador; con 0 no se muestra', async () => {
    const { calls } = installFakeApi({ 'inventory.lowStock': () => ({ today: '2026-12-10', count: 2, items: LOW }) })
    render(withSession(<Shell />, ['sales.create', 'cash.open']))
    await screen.findByPlaceholderText('Escanea o busca un producto (F2)')
    expect(screen.queryByTestId('low-stock-badge')).toBeNull()
    expect(calls.some((c) => c.path === 'inventory.lowStock')).toBe(false)
    cleanup()
    installFakeApi({ 'inventory.lowStock': () => ({ today: '2026-12-10', count: 0, items: [] }) })
    render(withSession(<Shell />, ADMIN))
    await screen.findByPlaceholderText('Escanea o busca un producto (F2)')
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(screen.queryByTestId('low-stock-badge')).toBeNull()
  })

  it('Shell: el contador se vuelve a consultar cada minuto', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let count = 1
    const { calls } = installFakeApi({ 'inventory.lowStock': () => ({ today: '2026-12-10', count, items: LOW.slice(0, count) }) })
    render(withSession(<Shell />, ADMIN))
    expect((await screen.findByTestId('low-stock-badge')).dataset.count).toBe('1')
    count = 2
    const before = calls.filter((c) => c.path === 'inventory.lowStock').length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    await waitFor(() => expect(screen.getByTestId('low-stock-badge').dataset.count).toBe('2'))
    expect(calls.filter((c) => c.path === 'inventory.lowStock').length).toBeGreaterThan(before)
  })

  it('Dashboard: tarjeta con nombre, existencia contra mínimo y atajo a Inventario', async () => {
    installFakeApi({
      'inventory.alerts': () => ({ today: '2026-12-10', expiryAlertDays: 7, lowStock: LOW, expiringSoon: [], expired: [], depleted: [] })
    })
    const navigate = vi.fn()
    render(withSession(<DashboardPage navigate={navigate} />, [...SESSION.permissions, 'inventory.view']))
    const card = await screen.findByTestId('low-stock-card')
    expect(within(card).getByText('Stock mínimo: 2 productos')).toBeTruthy()
    expect(within(card).getByText('Refresco cola')).toBeTruthy()
    expect(within(card).getByText('Jamón')).toBeTruthy()
    expect(card.textContent).toMatch(/2 pza.*mín\. 5 pza/)
    fireEvent.click(within(card).getByRole('button', { name: /Ir a Inventario/ }))
    expect(navigate).toHaveBeenCalledWith('inventory', { inventoryTab: 'alerts' })
  })

  it('Dashboard: sin inventory.view no consulta alertas ni muestra la tarjeta', async () => {
    const { calls } = installFakeApi({})
    render(withSession(<DashboardPage navigate={() => {}} />, SESSION.permissions))
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(screen.queryByTestId('low-stock-card')).toBeNull()
    expect(calls.some((c) => c.path === 'inventory.alerts')).toBe(false)
  })

  it('PosPage: tras cobrar, aviso no bloqueante con los productos en mínimo y refresco del contador', async () => {
    let lowStock: LowStockDto[] = [LOW[0]!]
    installFakeApi({
      'products.findByCode': () => product({ id: 1, name: 'Refresco cola', purchasePriceRef: 0 }),
      'sales.complete': () => ({
        sale: { id: 5, folio: 'V-000005', total: 2000, hasPendingTransfer: false },
        change: 0,
        lowStock
      }),
      'tickets.preview': () => ({ html: '<div class="pos-ticket" data-paper="80mm"></div>' })
    })
    const warning = vi.spyOn(toast, 'warning')
    const refresh = vi.fn()
    render(
      <StockAlertsContext.Provider value={{ refresh }}>
        {withSession(<PosPage navigate={() => {}} />)}
      </StockAlertsContext.Provider>
    )
    const sell = async () => {
      const input = (await screen.findByPlaceholderText('Escanea o busca un producto (F2)')) as HTMLInputElement
      fireEvent.change(input, { target: { value: '111' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await screen.findByText('Refresco cola')
      fireEvent.keyDown(window, { key: 'F12' })
      fireEvent.click(await screen.findByRole('button', { name: 'Exacto' }))
      fireEvent.click(screen.getByRole('button', { name: /Confirmar cobro/ }))
      await waitFor(() => expect(refresh).toHaveBeenCalled())
    }
    await sell()
    expect(warning).toHaveBeenCalledWith('Producto en stock mínimo', {
      id: 'pos-low-stock',
      description: '«Refresco cola» (2 pza de mín. 5 pza).',
      duration: 8000
    })
    // La venta quedó registrada (el aviso no bloquea el cierre del cobro).
    expect(screen.queryByRole('button', { name: /Confirmar cobro/ })).toBeNull()

    // Sin productos en mínimo: no hay aviso, pero sí se refresca el contador.
    warning.mockClear()
    refresh.mockClear()
    lowStock = []
    // Se cierra el aviso de venta registrada (sin ticket) y se cobra otra vez.
    fireEvent.click(screen.getByRole('button', { name: 'Sin ticket (Esc)' }))
    await sell()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(warning).not.toHaveBeenCalled()
  })
})

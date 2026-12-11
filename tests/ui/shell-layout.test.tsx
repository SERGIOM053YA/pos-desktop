// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PermissionKey } from '@shared/permissions'
import { SessionProvider } from '@/app/session'
import { Shell } from '@/app/Shell'
import { installFakeApi, REGISTER, SESSION } from './fake-api'

/** Shell rediseñado: menú agrupado, pantallas bajo demanda (React.lazy) e indicador de caja. */

// Una pantalla lazy que falla al renderizar y otra cuyo chunk no se puede cargar.
vi.mock('@/pages/audit/AuditPage', () => ({
  AuditPage: () => {
    throw new Error('fallo simulado en auditoría')
  }
}))
// Inventario: el chunk falla la primera vez y carga al reintentar (fallo de red transitorio).
const inventoryChunk = vi.hoisted(() => ({ failures: 1 }))
vi.mock('@/pages/inventory/InventoryPage', () => ({
  get InventoryPage() {
    if (inventoryChunk.failures-- > 0) throw new Error('chunk de inventario no disponible')
    return () => <h1>Inventario simulado</h1>
  }
}))
vi.mock('@/pages/backups/BackupsPage', () => {
  throw new Error('chunk de respaldos no disponible')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const ADMIN: PermissionKey[] = [...SESSION.permissions, 'categories.manage', 'audit.view', 'backups.create', 'inventory.view']

function renderShell(permissions: PermissionKey[] = ADMIN) {
  return render(
    <SessionProvider initial={{ ...SESSION, permissions }}>
      <Shell />
    </SessionProvider>
  )
}

const nav = (name: string) => within(screen.getByRole('navigation')).getByRole('button', { name })

describe('Shell: menú agrupado', () => {
  it('agrupa las opciones en Operación, Catálogo e inventario y Administración, y marca la activa', async () => {
    installFakeApi()
    renderShell()
    const groups = within(screen.getByRole('navigation')).getAllByRole('group')
    expect(groups.map((g) => g.getAttribute('aria-label'))).toEqual(['Operación', 'Catálogo e inventario', 'Administración'])
    expect(within(groups[0]!).getAllByRole('button').map((b) => b.textContent)).toEqual(['Inicio', 'Punto de venta', 'Ventas', 'Caja'])
    expect(nav('Punto de venta').getAttribute('aria-current')).toBe('page')
    expect(screen.getByTestId('current-screen').textContent).toBe('Punto de venta')
    await screen.findByPlaceholderText('Escanea o busca un producto (F2)')
  })

  it('un grupo sin opciones permitidas no se muestra', async () => {
    installFakeApi()
    renderShell(['sales.create'])
    const groups = within(screen.getByRole('navigation')).getAllByRole('group')
    expect(groups.map((g) => g.getAttribute('aria-label'))).toEqual(['Operación'])
    await screen.findByPlaceholderText('Escanea o busca un producto (F2)')
  })
})

describe('Shell: pantallas bajo demanda (PERF-002)', () => {
  it('muestra un indicador mientras carga la pantalla y luego la pantalla real', async () => {
    installFakeApi({ 'catalog.categories': () => [{ id: 1, name: 'Lácteos', isActive: true }] })
    renderShell()
    fireEvent.click(nav('Categorías'))
    expect(screen.getByRole('status').textContent).toContain('Cargando Categorías')
    expect(await screen.findByRole('heading', { name: 'Categorías' })).toBeTruthy()
    expect(await screen.findByText('Lácteos')).toBeTruthy()
    expect(screen.getByTestId('current-screen').textContent).toBe('Categorías')
  })

  it('una pantalla lazy que falla queda dentro de su ErrorBoundary y el menú sigue funcionando', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    installFakeApi()
    renderShell()
    fireEvent.click(nav('Auditoría'))
    expect((await screen.findByRole('alert')).textContent).toContain('Algo salió mal en Auditoría')
    fireEvent.click(nav('Caja'))
    await screen.findByRole('heading', { name: 'Caja' })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('si el chunk de una pantalla no se puede cargar, se informa en lugar de dejarla en blanco', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    installFakeApi()
    renderShell()
    fireEvent.click(nav('Respaldos'))
    expect((await screen.findByRole('alert')).textContent).toContain('Algo salió mal en Respaldos')
    expect(nav('Inicio')).toBeTruthy()
  })
})

describe('Shell: reintento de una pantalla bajo demanda', () => {
  it('«Reintentar» vuelve a pedir el chunk y muestra la pantalla si ahora carga', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    installFakeApi()
    renderShell()
    fireEvent.click(nav('Inventario y lotes'))
    expect((await screen.findByRole('alert')).textContent).toContain('Algo salió mal en Inventario y lotes')
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }))
    expect(await screen.findByRole('heading', { name: 'Inventario simulado' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('Shell: indicador de estado de caja', () => {
  it('de Caja al POS se consulta la caja una sola vez (la consulta del POS alimenta el indicador)', async () => {
    const { calls } = installFakeApi({ 'cash.summary': () => null, 'cash.list': () => [], 'catalog.categories': () => [] })
    renderShell()
    await screen.findByRole('button', { name: 'Caja abierta. Ir a la pantalla de Caja' })
    fireEvent.click(nav('Caja'))
    await screen.findByRole('heading', { name: 'Caja' })
    await waitFor(() => expect(calls.some((c) => c.path === 'cash.summary')).toBe(true))
    const before = calls.filter((c) => c.path === 'cash.current').length
    fireEvent.click(nav('Punto de venta'))
    await screen.findByPlaceholderText('Escanea o busca un producto (F2)')
    await waitFor(() => expect(calls.filter((c) => c.path === 'cash.current').length).toBe(before + 1))
    await new Promise((r) => setTimeout(r, 50))
    expect(calls.filter((c) => c.path === 'cash.current').length).toBe(before + 1)
    expect(screen.getByRole('button', { name: 'Caja abierta. Ir a la pantalla de Caja' })).toBeTruthy()
  })

  it('caja abierta: lo indica con quién la abrió y lleva a Caja con un clic', async () => {
    installFakeApi({ 'cash.summary': () => null, 'cash.list': () => [] })
    renderShell()
    const indicator = await screen.findByRole('button', { name: 'Caja abierta. Ir a la pantalla de Caja' })
    expect(indicator.getAttribute('data-cash-state')).toBe('open')
    expect(indicator.textContent).toContain(REGISTER.openedByName)
    fireEvent.click(indicator)
    expect(await screen.findByRole('heading', { name: 'Caja' })).toBeTruthy()
    expect(nav('Caja').getAttribute('aria-current')).toBe('page')
  })

  it('caja cerrada: lo indica y se actualiza al volver de Caja', async () => {
    let open = false
    const { calls } = installFakeApi({ 'cash.current': () => (open ? REGISTER : null), 'cash.summary': () => null, 'cash.list': () => [] })
    renderShell()
    const closed = await screen.findByRole('button', { name: 'Caja cerrada. Ir a la pantalla de Caja' })
    expect(closed.getAttribute('data-cash-state')).toBe('closed')

    fireEvent.click(nav('Caja'))
    await screen.findByRole('heading', { name: 'Caja' })
    open = true // se abrió la caja en esa pantalla
    fireEvent.click(nav('Inicio'))
    await screen.findByRole('button', { name: 'Caja abierta. Ir a la pantalla de Caja' })

    // Pantallas que no son Caja ni POS no vuelven a consultar el estado.
    const count = calls.filter((c) => c.path === 'cash.current').length
    fireEvent.click(nav('Ventas'))
    await screen.findByRole('heading', { name: 'Ventas' })
    expect(calls.filter((c) => c.path === 'cash.current').length).toBe(count)
  })

  it('sin permiso de Caja el indicador solo informa (no es botón)', async () => {
    installFakeApi()
    renderShell(['sales.create'])
    const status = await waitFor(() => {
      const el = document.querySelector('[data-cash-state="open"]')
      if (!el) throw new Error('sin indicador')
      return el
    })
    expect(status.tagName).toBe('DIV')
    expect(status.getAttribute('role')).toBe('status')
    expect(screen.queryByRole('button', { name: /Ir a la pantalla de Caja/ })).toBeNull()
  })
})

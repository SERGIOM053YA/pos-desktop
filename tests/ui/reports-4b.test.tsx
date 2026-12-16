// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PermissionKey } from '@shared/permissions'
import type { InventoryReportDto, SalesDetailDto, SalesReportDto } from '@shared/types'
import { SessionProvider, useSession } from '@/app/session'
import { compactMoney, DENSE_DAYS, HBarChart, TrendChart } from '@/pages/reports/charts'
import { fillDays, ReportsPage, reportTabs, topProductBars } from '@/pages/reports/ReportsPage'
import { SalesDetailTab, TICKETS_PER_PAGE } from '@/pages/reports/SalesDetailTab'
import { installFakeApi, SESSION } from './fake-api'

const errors: unknown[][] = []
beforeEach(() => {
  errors.length = 0
  vi.spyOn(console, 'error').mockImplementation((...a) => void errors.push(a))
  vi.spyOn(console, 'warn').mockImplementation((...a) => void errors.push(a))
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  // Gráficos y pestañas sin warnings ni errores de React en jsdom.
  expect(errors).toEqual([])
})

const fig = { salesCount: 2, gross: 52500, discounts: 0, refunds: 11500, net: 41000, cost: 35000, profit: 6000 }
const products = Array.from({ length: 12 }, (_, i) => ({
  productId: i + 1,
  productName: `Producto ${String(i + 1).padStart(2, '0')}`,
  factor: i === 11 ? 1000 : 1,
  baseUnit: (i === 11 ? 'g' : 'piece') as 'g' | 'piece',
  // El 12 vende poco en importe pero muchas unidades (kg).
  qty: i === 11 ? 90_000 : 12 - i,
  net: i === 11 ? 100 : (12 - i) * 1000,
  cost: 0,
  profit: 0
}))

const REPORT: SalesReportDto = {
  from: '2026-12-01',
  to: '2026-12-10',
  timezone: 'America/Mexico_City',
  userId: null,
  userName: null,
  totals: { ...fig, cancelledCount: 0, cancelledTotal: 0, wasteCost: 0 },
  byDay: [
    { day: '2026-12-09', ...fig },
    { day: '2026-12-10', ...fig, salesCount: 0, gross: 0, net: -11500 }
  ],
  byCashier: [
    { userId: 2, userName: 'Ana Vendedora', ...fig, averageTicket: 26250 },
    { userId: 3, userName: 'Beto Cajero', ...fig, net: 1000, averageTicket: 1001 }
  ],
  topProducts: products,
  topProductsTotal: 12,
  byPayment: [],
  registers: [
    {
      id: 7,
      status: 'closed',
      openedAt: '2026-12-09T15:00:00.000Z',
      closedAt: '2026-12-10T02:00:00.000Z',
      openedByName: 'Dueño',
      closedByName: 'Gerente',
      expectedCash: 60000,
      countedCash: 59500,
      difference: -500,
      totalSales: 52500,
      openingAmount: 10000,
      cashSales: 52500,
      transferSales: 3000,
      movementsIn: 1000,
      movementsOut: 1000,
      cashRefunds: 2500,
      salesCount: 2,
      expectedCashNow: 60000
    }
  ]
}

const DETAIL: SalesDetailDto = {
  from: '2026-12-01',
  to: '2026-12-10',
  timezone: 'America/Mexico_City',
  userId: null,
  userName: null,
  status: null,
  tickets: [
    {
      saleId: 5,
      folio: 'V-000005',
      completedAt: '2026-12-09T18:00:00.000Z',
      userId: 2,
      userName: 'Ana Vendedora',
      status: 'partially_refunded',
      methods: ['cash', 'transfer'],
      cashPaid: 5000,
      transferPaid: 5002,
      subtotal: 11002,
      discountTotal: 1000,
      total: 10002,
      refunded: 2000,
      lines: [
        { saleDetailId: 1, productId: 1, productName: 'Jamón de pavo', factor: 1000, baseUnit: 'g', qty: 500, unitPrice: 18000, discount: 818, lineTotal: 8182 },
        { saleDetailId: 2, productId: 2, productName: 'Jabón', factor: 1, baseUnit: 'piece', qty: 2, unitPrice: 1001, discount: 182, lineTotal: 1820 }
      ]
    }
  ],
  totals: { ticketCount: 1, lineCount: 2, subtotal: 11002, discounts: 1000, total: 10002, refunded: 2000, net: 8002, cancelledCount: 0, cancelledTotal: 0 }
}

const INVENTORY: InventoryReportDto = {
  today: '2026-12-11',
  expiryDays: 30,
  categoryId: null,
  stockStatus: 'all',
  rows: [
    {
      productId: 1,
      internalCode: 'P-000001',
      productName: 'Queso panela',
      categoryId: 3,
      categoryName: 'Lácteos',
      unitCode: 'kg',
      factor: 1000,
      baseUnit: 'g',
      stock: 700,
      minStock: 500,
      status: 'ok',
      salePrice: 15000,
      costValue: 6981,
      saleValue: 10500,
      margin: 3519,
      expiringQty: 200,
      expiringBatches: 1,
      expiredQty: 333,
      expiredBatches: 1,
      expiredCostValue: 4111
    }
  ],
  kpis: { activeSkus: 1, costValue: 6981, saleValue: 10500, margin: 3519, lowStockCount: 0, outOfStockCount: 0, expiredBatches: 1, expiringBatches: 1, expiredCostValue: 4111 }
}

function renderPage(permissions: PermissionKey[]) {
  return render(
    <SessionProvider initial={{ ...SESSION, permissions }}>
      <ReportsPage navigate={() => {}} />
    </SessionProvider>
  )
}

const consult = () => fireEvent.click(screen.getByRole('button', { name: /^Consultar$/ }))
const openTab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }))

describe('Bloque 4B · utilidades de gráficos', () => {
  it('moneda compacta en ejes, top 10 por importe y por unidades, pestañas por permiso', () => {
    expect(compactMoney(0)).toBe('$0')
    expect(compactMoney(99_50)).toBe('$99.5')
    expect(compactMoney(1_250_000)).toBe('$12.5 mil')
    expect(compactMoney(250_000_000)).toBe('$2.5 M')
    expect(compactMoney(-1_150_000)).toBe('-$11.5 mil')
    expect(compactMoney(99_995)).toBe('$1 mil')
    expect(compactMoney(95_000)).toBe('$950')
    expect(compactMoney(99_999_999)).toBe('$1 M')
    expect(fillDays('2026-12-08', '2026-12-11', [{ day: '2026-12-10', net: 500 }])).toEqual([
      { day: '2026-12-08', value: 0 },
      { day: '2026-12-09', value: 0 },
      { day: '2026-12-10', value: 500 },
      { day: '2026-12-11', value: 0 }
    ])
    expect(fillDays('2025-12-09', '2026-12-09', [])).toHaveLength(366)
    const byAmount = topProductBars(products, 'amount')
    expect(byAmount).toHaveLength(10)
    expect(byAmount[0]!.label).toBe('Producto 01')
    expect(byAmount.some((b) => b.label === 'Producto 12')).toBe(false)
    const byUnits = topProductBars(products, 'units')
    expect(byUnits[0]).toMatchObject({ label: 'Producto 12', display: '90 kg' })
    const can = (list: string[]) => (p: PermissionKey) => list.includes(p)
    expect(reportTabs(can(['reports.own'])).map((t) => t.id)).toEqual(['summary', 'salesDetail', 'cashiers', 'topProducts'])
    expect(reportTabs(can(['reports.own', 'products.view'])).map((t) => t.id)).not.toContain('inventory')
    expect(reportTabs(can(['reports.own', 'inventory.view'])).map((t) => t.id)).toContain('inventory')
    expect(reportTabs(can(['reports.global'])).map((t) => t.id)).toEqual(['summary', 'salesDetail', 'registers', 'inventory', 'cashiers', 'topProducts'])
  })
})

/** Anchos (%) de las barras de un gráfico horizontal, en orden. */
const widths = (chart: HTMLElement) =>
  [...chart.querySelectorAll<HTMLElement>('[aria-hidden] > span')].map((el) => Number.parseFloat(el.style.width))

describe('Bloque 4B · gráfico de barras', () => {
  it('barras proporcionales al valor y negativas en rojo', () => {
    render(
      <HBarChart
        label="Prueba"
        data={[
          { key: 1, label: 'Uno', value: 200, display: '$2.00' },
          { key: 2, label: 'Dos', value: -50, display: '-$0.50' }
        ]}
      />
    )
    const chart = screen.getByRole('img', { name: 'Prueba' })
    expect(widths(chart)).toEqual([100, 25])
    const bars = [...chart.querySelectorAll<HTMLElement>('[aria-hidden] > span')]
    expect(bars[0]!.className).toContain('bg-primary')
    expect(bars[1]!.className).toContain('bg-destructive')
  })
})

describe('Bloque 4B · ReportsPage', () => {
  it('resumen con tendencia; vendedores con comparativa y ticket promedio; más vendidos con métrica; cortes expandibles; exportar .xlsx', async () => {
    const { calls } = installFakeApi({ 'reports.sales': () => REPORT, 'reports.exportExcel': () => 'C:\\Docs\\reporte.xlsx' })
    renderPage(['reports.global'])
    expect(screen.queryByRole('button', { name: /Exportar Excel/ })).toBeNull()
    consult()
    await screen.findByText('Tendencia de ventas netas')
    const trend = screen.getByRole('img', { name: 'Tendencia de ventas netas por día' })
    expect(within(trend).getByTitle('10/12: -$115.00')).toBeTruthy()
    // Del 1 al 10 de diciembre: los días sin movimiento aparecen en cero.
    expect(within(trend).getByTitle('05/12: $0.00')).toBeTruthy()
    expect(trend.querySelectorAll('[title]')).toHaveLength(10)

    openTab('Vendedores')
    const comparison = screen.getByRole('img', { name: 'Venta neta por vendedor' })
    expect(within(comparison).getByText('Ana Vendedora')).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'Ticket promedio' })).toBeTruthy()
    expect(screen.getByText('$262.50')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Exportar Excel/ }))
    expect(await screen.findByText('Reporte guardado en C:\\Docs\\reporte.xlsx')).toBeTruthy()
    expect(calls.find((c) => c.path === 'reports.exportExcel')!.input).toEqual({
      view: 'cashiers',
      filters: { from: '2026-12-01', to: '2026-12-10', userId: null, topProducts: 500 }
    })

    openTab('Más vendidos')
    const chart = () => screen.getByRole('img', { name: /Top 10 por/ })
    expect(chart().getAttribute('aria-label')).toBe('Top 10 por importe')
    expect(within(chart()).getAllByText(/^Producto/)).toHaveLength(10)
    expect(within(chart()).getAllByText(/^Producto/)[0]!.textContent).toBe('Producto 01')
    // Por importe: 12000 es el máximo; el segundo (11000) mide 91.67 %.
    expect(widths(chart())[0]).toBe(100)
    expect(widths(chart())[1]).toBeCloseTo(91.67, 1)
    expect(screen.getByText('Todos los productos (12)')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Unidades' }))
    expect(screen.getByRole('button', { name: 'Unidades' }).getAttribute('aria-pressed')).toBe('true')
    expect(chart().getAttribute('aria-label')).toBe('Top 10 por unidades')
    expect(within(chart()).getAllByText(/^Producto/)[0]!.textContent).toBe('Producto 12')
    expect(within(chart()).getByText('90 kg')).toBeTruthy()
    // Por unidades: 90 kg es el máximo; 12 piezas miden 13.33 %, no el ancho por importe.
    expect(widths(chart())[0]).toBe(100)
    expect(widths(chart())[1]).toBeCloseTo(13.33, 1)

    openTab('Cortes de caja')
    expect(screen.queryByText('Fondo inicial')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Ver detalle de la caja 7' }))
    const detail = screen.getByLabelText('Detalle de la caja 7')
    expect(within(detail).getByText('Fondo inicial')).toBeTruthy()
    expect(within(detail).getByText('$30.00')).toBeTruthy()
    expect(within(detail).getByText('Gerente')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Exportar Excel/ }))
    await waitFor(() => expect(calls.filter((c) => c.path === 'reports.exportExcel')).toHaveLength(2))
    expect(calls.filter((c) => c.path === 'reports.exportExcel')[1]!.input).toMatchObject({ view: 'registers' })
  })

  it('ventas con detalle: filtro de estado, tickets con líneas y exportación con los filtros consultados', async () => {
    const { calls } = installFakeApi({ 'reports.salesDetail': () => DETAIL, 'reports.exportExcel': () => null })
    renderPage(['reports.global'])
    openTab('Ventas con detalle')
    expect(screen.getByText('Elige el periodo y presiona Consultar.')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Desde'), { target: { value: '2026-12-01' } })
    fireEvent.change(screen.getByLabelText('Hasta'), { target: { value: '2026-12-10' } })
    fireEvent.change(screen.getByLabelText('Estado'), { target: { value: 'partially_refunded' } })
    consult()
    expect(await screen.findByText('V-000005')).toBeTruthy()
    expect(calls.find((c) => c.path === 'reports.salesDetail')!.input).toEqual({ from: '2026-12-01', to: '2026-12-10', userId: null, status: 'partially_refunded' })
    expect(calls.some((c) => c.path === 'reports.sales')).toBe(false)
    expect(screen.getByText('Jamón de pavo')).toBeTruthy()
    expect(screen.getByText('0.5 kg')).toBeTruthy()
    expect(screen.getByText('$81.82')).toBeTruthy()
    expect(screen.getByText('Efectivo + Transferencia')).toBeTruthy()
    // El formulario cambia, pero el Excel usa los filtros del reporte mostrado.
    fireEvent.change(screen.getByLabelText('Estado'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: /Exportar Excel/ }))
    await waitFor(() => expect(calls.some((c) => c.path === 'reports.exportExcel')).toBe(true))
    expect(calls.find((c) => c.path === 'reports.exportExcel')!.input).toEqual({
      view: 'salesDetail',
      filters: { from: '2026-12-01', to: '2026-12-10', userId: null, status: null }
    })
  })

  it('inventario: filtros, tarjetas KPI, caducados aparte y exportación', async () => {
    const { calls } = installFakeApi({
      'catalog.categories': () => [{ id: 3, name: 'Lácteos', isActive: true }],
      'reports.inventory': () => INVENTORY,
      'reports.exportExcel': () => 'C:\\Docs\\inventario.xlsx'
    })
    renderPage(['reports.global'])
    openTab('Inventario')
    expect(screen.queryByLabelText('Desde')).toBeNull()
    await screen.findByRole('option', { name: 'Lácteos' })
    fireEvent.change(screen.getByLabelText('Categoría'), { target: { value: '3' } })
    fireEvent.change(screen.getByLabelText('Estado de stock'), { target: { value: 'low' } })
    fireEvent.change(screen.getByLabelText('Caduca en (días)'), { target: { value: '0' } })
    expect((screen.getByRole('button', { name: /Consultar inventario/ }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Caduca en (días)'), { target: { value: '15' } })
    fireEvent.click(screen.getByRole('button', { name: /Consultar inventario/ }))
    expect(await screen.findByText('Queso panela')).toBeTruthy()
    expect(calls.find((c) => c.path === 'reports.inventory')!.input).toEqual({ categoryId: 3, stockStatus: 'low', expiryDays: 15 })
    expect(screen.getByText('SKUs activos')).toBeTruthy()
    expect(screen.getByText('Valor a costo (vendible)')).toBeTruthy()
    expect(screen.getAllByText('$69.81')).toHaveLength(2)
    expect(screen.getByText('0.7 kg')).toBeTruthy()
    expect(screen.getByText('0.333 kg')).toBeTruthy()
    expect(screen.getByText('1 / 1')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Exportar Excel/ }))
    expect(await screen.findByText('Reporte guardado en C:\\Docs\\inventario.xlsx')).toBeTruthy()
    expect(calls.find((c) => c.path === 'reports.exportExcel')!.input).toEqual({
      view: 'inventory',
      filters: { categoryId: null, stockStatus: 'all', expiryDays: 30 }
    })
  })

  it('avisa cuando «Más vendidos» no trae todos los productos del periodo', async () => {
    installFakeApi({ 'reports.sales': () => ({ ...REPORT, topProductsTotal: 640 }) })
    renderPage(['reports.global'])
    consult()
    await screen.findByText('Tendencia de ventas netas')
    openTab('Más vendidos')
    expect(screen.getByText('Primeros 12 de 640 productos')).toBeTruthy()
  })

  it('reports.own: sin Cortes ni Inventario; vendedores sin comparativa; errores de exportación visibles', async () => {
    const own = { ...REPORT, userId: 2, userName: 'Ana Vendedora', byCashier: [REPORT.byCashier[0]!], registers: [] }
    const { calls } = installFakeApi({
      'reports.sales': () => own,
      'reports.exportExcel': () => {
        throw new Error('No se pudo guardar «vendedores.xlsx»: está abierto en otro programa')
      }
    })
    renderPage(['reports.own', 'products.view'])
    expect(screen.queryByRole('tab', { name: 'Cortes de caja' })).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Inventario' })).toBeNull()
    consult()
    await screen.findByText('Tendencia de ventas netas')
    expect(calls.find((c) => c.path === 'reports.sales')!.input).toEqual({ from: expect.any(String), to: expect.any(String), userId: null, topProducts: 500 })
    openTab('Vendedores')
    expect(screen.queryByRole('img', { name: 'Venta neta por vendedor' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Exportar Excel/ }))
    expect(await screen.findByText(/abierto en otro programa/)).toBeTruthy()
    // reports.own nunca manda otro cajero: userId null, el Main fija al usuario autenticado.
    expect(calls.find((c) => c.path === 'reports.exportExcel')!.input).toMatchObject({ view: 'cashiers', filters: { userId: null } })
  })
})

/** Reporte de detalle con `n` tickets de una línea cada uno (folios V-000001…). */
function detailWith(n: number, seed = 0): SalesDetailDto {
  const base = DETAIL.tickets[0]!
  const tickets = Array.from({ length: n }, (_, i) => ({
    ...base,
    saleId: seed + i + 1,
    folio: `V-${String(seed + i + 1).padStart(6, '0')}`,
    lines: [{ ...base.lines[1]!, saleDetailId: seed + i + 1, productName: `Línea ${seed + i + 1}` }]
  }))
  return { ...DETAIL, tickets, totals: { ...DETAIL.totals, ticketCount: n, lineCount: n, total: 123_456_78 } }
}

const folios = () => screen.queryAllByText(/^V-\d{6}$/).map((el) => el.textContent)
const pager = () => screen.queryByRole('navigation', { name: 'Paginación de tickets' })
const btn = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement

describe('PERF-4B-001 · paginación de «Ventas con detalle»', () => {
  it(`solo pinta ${TICKETS_PER_PAGE} tickets; Siguiente/Anterior cambian la página; KPIs sobre todo el periodo`, () => {
    render(<SalesDetailTab report={detailWith(120)} />)
    expect(folios()).toHaveLength(50)
    expect(folios()[0]).toBe('V-000001')
    expect(folios()[49]).toBe('V-000050')
    expect(screen.queryByText('V-000051')).toBeNull()
    expect(screen.queryByText('Línea 51')).toBeNull()
    expect(screen.getByText('Página 1 de 3 · Mostrando 1–50 de 120 tickets')).toBeTruthy()
    // KPIs con los totales del periodo completo, no de la página.
    expect(screen.getByText('Tickets vigentes (120)')).toBeTruthy()
    expect(screen.getByText('$123,456.78')).toBeTruthy()
    expect(btn('Anterior').disabled).toBe(true)
    fireEvent.click(btn('Siguiente'))
    expect(folios()[0]).toBe('V-000051')
    expect(folios()).toHaveLength(50)
    expect(screen.queryByText('V-000001')).toBeNull()
    expect(screen.getByText('Página 2 de 3 · Mostrando 51–100 de 120 tickets')).toBeTruthy()
    fireEvent.click(btn('Siguiente'))
    expect(folios()).toHaveLength(20)
    expect(folios()[19]).toBe('V-000120')
    expect(screen.getByText('Página 3 de 3 · Mostrando 101–120 de 120 tickets')).toBeTruthy()
    expect(btn('Siguiente').disabled).toBe(true)
    // El botón pulsado quedó deshabilitado: el foco no se pierde, pasa a «Anterior».
    expect(document.activeElement).toBe(btn('Anterior'))
    fireEvent.click(btn('Anterior'))
    expect(folios()[0]).toBe('V-000051')
    expect(btn('Anterior').disabled).toBe(false)
    fireEvent.click(btn('Anterior'))
    expect(btn('Anterior').disabled).toBe(true)
    expect(document.activeElement).toBe(btn('Siguiente'))
  })

  it('un reporte nuevo vuelve a la página 1', () => {
    const { rerender } = render(<SalesDetailTab report={detailWith(120)} />)
    fireEvent.click(btn('Siguiente'))
    fireEvent.click(btn('Siguiente'))
    expect(screen.getByText(/^Página 3 de 3/)).toBeTruthy()
    // Mismo contenido pero objeto nuevo (otra consulta): página 1.
    rerender(<SalesDetailTab report={detailWith(120)} />)
    expect(screen.getByText('Página 1 de 3 · Mostrando 1–50 de 120 tickets')).toBeTruthy()
    expect(folios()[0]).toBe('V-000001')
    fireEvent.click(btn('Siguiente'))
    // Un reporte más corto (filtro distinto) tampoco deja una página fuera de rango.
    rerender(<SalesDetailTab report={detailWith(7, 500)} />)
    expect(screen.getByText('Página 1 de 1 · Mostrando 1–7 de 7 tickets')).toBeTruthy()
    expect(folios()).toEqual(Array.from({ length: 7 }, (_, i) => `V-${String(501 + i).padStart(6, '0')}`))
  })

  it('bordes: 0, exactamente 50 y 51 tickets', () => {
    const { rerender } = render(<SalesDetailTab report={detailWith(0)} />)
    expect(screen.getByText('Sin ventas en el periodo.')).toBeTruthy()
    expect(pager()).toBeNull()
    rerender(<SalesDetailTab report={detailWith(50)} />)
    expect(folios()).toHaveLength(50)
    expect(screen.getByText('Página 1 de 1 · Mostrando 1–50 de 50 tickets')).toBeTruthy()
    expect(btn('Anterior').disabled).toBe(true)
    expect(btn('Siguiente').disabled).toBe(true)
    rerender(<SalesDetailTab report={detailWith(51)} />)
    expect(screen.getByText('Página 1 de 2 · Mostrando 1–50 de 51 tickets')).toBeTruthy()
    fireEvent.click(btn('Siguiente'))
    expect(folios()).toEqual(['V-000051'])
    expect(screen.getByText('Página 2 de 2 · Mostrando 51–51 de 51 tickets')).toBeTruthy()
    expect(btn('Siguiente').disabled).toBe(true)
  })

  it('en la página: nueva consulta regresa a la página 1 y el Excel sigue pidiendo todos los tickets', async () => {
    let n = 0
    const { calls } = installFakeApi({ 'reports.salesDetail': () => detailWith(120, 1000 * n++), 'reports.exportExcel': () => null })
    renderPage(['reports.global'])
    openTab('Ventas con detalle')
    consult()
    expect(await screen.findByText('Página 1 de 3 · Mostrando 1–50 de 120 tickets')).toBeTruthy()
    fireEvent.click(btn('Siguiente'))
    expect(screen.getByText(/^Página 2 de 3/)).toBeTruthy()
    consult()
    expect(await screen.findByText('V-001001')).toBeTruthy()
    expect(screen.getByText(/^Página 1 de 3/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Exportar Excel/ }))
    await waitFor(() => expect(calls.some((c) => c.path === 'reports.exportExcel')).toBe(true))
    // El Excel lo arma el Main con los filtros, no con la página visible.
    expect(calls.find((c) => c.path === 'reports.exportExcel')!.input).toEqual({
      view: 'salesDetail',
      filters: { from: expect.any(String), to: expect.any(String), userId: null, status: null }
    })
  })
})

describe('UX-4B-001 · tendencia densa y pestañas con teclado', () => {
  const days = (n: number) => Array.from({ length: n }, (_, i) => ({ day: `d${i}`, value: (i % 5) * 100 }))

  it(`sin gap-px con más de ${DENSE_DAYS} días; con ${DENSE_DAYS} o menos se conserva`, () => {
    const { rerender } = render(<TrendChart label="T" points={days(DENSE_DAYS)} />)
    const parts = () => {
      const fig = screen.getByRole('img', { name: 'T' })
      return { fig, bars: fig.querySelector('[data-trend="bars"]')!, labels: fig.querySelector('[data-trend="labels"]')! }
    }
    expect(parts().bars.className.split(' ')).toContain('gap-px')
    expect(parts().labels.className.split(' ')).toContain('gap-px')
    expect(parts().fig.hasAttribute('data-dense')).toBe(false)
    for (const n of [DENSE_DAYS + 1, 366]) {
      rerender(<TrendChart label="T" points={days(n)} />)
      expect(parts().bars.className.split(' ')).not.toContain('gap-px')
      expect(parts().labels.className.split(' ')).not.toContain('gap-px')
      expect(parts().fig.getAttribute('data-dense')).toBe('true')
    }
  })

  it('flechas, Home y End mueven foco y selección; pestañas ligadas a su panel', () => {
    installFakeApi({})
    renderPage(['reports.global'])
    const tabs = screen.getAllByRole('tab')
    const names = tabs.map((t) => t.textContent)
    expect(names).toEqual(['Resumen general', 'Ventas con detalle', 'Cortes de caja', 'Inventario', 'Vendedores', 'Más vendidos'])
    const selected = () => screen.getAllByRole('tab').find((t) => t.getAttribute('aria-selected') === 'true')!
    const check = (name: string) => {
      const tab = selected()
      expect(tab.textContent).toBe(name)
      expect(document.activeElement).toBe(tab)
      // Tabindex itinerante: solo la pestaña activa entra en el orden de Tab.
      expect(screen.getAllByRole('tab').filter((t) => t.tabIndex === 0)).toEqual([tab])
      const panel = screen.getByRole('tabpanel')
      expect(tab.getAttribute('aria-controls')).toBe(panel.id)
      // Solo la pestaña activa apunta a un panel (las demás no dejan referencias colgantes).
      expect(screen.getAllByRole('tab').filter((t) => t.hasAttribute('aria-controls'))).toEqual([tab])
      expect(panel.tabIndex).toBe(0)
      expect(panel.getAttribute('aria-labelledby')).toBe(tab.id)
      expect(screen.getByRole('tabpanel', { name })).toBe(panel)
    }
    const list = screen.getByRole('tablist')
    tabs[0]!.focus()
    fireEvent.keyDown(list, { key: 'ArrowRight' })
    check('Ventas con detalle')
    fireEvent.keyDown(list, { key: 'End' })
    check('Más vendidos')
    fireEvent.keyDown(list, { key: 'ArrowRight' })
    check('Resumen general')
    fireEvent.keyDown(list, { key: 'ArrowLeft' })
    check('Más vendidos')
    fireEvent.keyDown(list, { key: 'Home' })
    check('Resumen general')
    fireEvent.keyDown(list, { key: 'ArrowLeft' })
    fireEvent.keyDown(list, { key: 'ArrowLeft' })
    check('Vendedores')
    // Otras teclas, o flechas con modificadores (atajos del sistema), no cambian la pestaña.
    fireEvent.keyDown(list, { key: 'a' })
    fireEvent.keyDown(list, { key: 'ArrowRight', altKey: true })
    fireEvent.keyDown(list, { key: 'ArrowLeft', ctrlKey: true })
    fireEvent.keyDown(list, { key: 'Home', metaKey: true })
    check('Vendedores')
  })
})

describe('UX-4B-001 · pestaña activa que deja de estar permitida', () => {
  it('cae a la primera pestaña: sigue habiendo una pestaña enfocable y el panel ligado', () => {
    installFakeApi({})
    let demote: () => void = () => {}
    function Demoter() {
      const { session, setSession } = useSession()
      demote = () => setSession({ ...session!, permissions: ['reports.own'] })
      return null
    }
    render(
      <SessionProvider initial={{ ...SESSION, permissions: ['reports.global'] }}>
        <Demoter />
        <ReportsPage navigate={() => {}} />
      </SessionProvider>
    )
    openTab('Cortes de caja')
    act(() => demote())
    expect(screen.queryByRole('tab', { name: 'Cortes de caja' })).toBeNull()
    const active = screen.getAllByRole('tab').filter((t) => t.tabIndex === 0)
    expect(active.map((t) => t.textContent)).toEqual(['Resumen general'])
    expect(active[0]!.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(active[0]!.id)
    active[0]!.focus()
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowLeft' })
    expect(document.activeElement!.textContent).toBe('Más vendidos')
  })
})

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { PermissionKey } from '@shared/permissions'
import type { SaleDto, SalesReportDto } from '@shared/types'
import { SessionProvider } from '@/app/session'
import { ReportsPage } from '@/pages/reports/ReportsPage'
import { SalesPage } from '@/pages/sales/SalesPage'
import { installFakeApi, REGISTER, SESSION } from './fake-api'

afterEach(() => cleanup())

const SALE: SaleDto = {
  id: 7,
  folio: 'V-000007',
  status: 'completed',
  cashRegisterId: 1,
  userId: 1,
  userName: 'Cajero',
  subtotal: 1000,
  discountTotal: 0,
  total: 1000,
  paid: 1000,
  collected: 1000,
  balanceDue: 0,
  hasPendingTransfer: false,
  itemCount: 1,
  createdAt: '2026-12-10T15:00:00.000Z',
  completedAt: '2026-12-10T15:00:00.000Z',
  authorizedByName: null,
  lines: [
    {
      id: 1,
      productId: 1,
      productName: 'Jabón',
      qty: 2,
      factor: 1,
      baseUnit: 'piece',
      unitPrice: 500,
      priceType: 'retail',
      discountAmount: 0,
      lineTotal: 1000,
      qtyRefunded: 0,
      refundedAmount: 0
    }
  ],
  payments: [],
  cancelledAt: null,
  cancelledByName: null,
  cancelReason: null,
  refundedTotal: 0,
  refunds: []
}

function render_(node: React.ReactNode, permissions: PermissionKey[]) {
  return render(<SessionProvider initial={{ ...SESSION, permissions }}>{node}</SessionProvider>)
}

async function openSale(sale: SaleDto, current: unknown) {
  installFakeApi({
    'sales.list': () => [],
    'cash.list': () => [],
    'sales.refunds': () => [],
    'sales.findByFolio': () => sale,
    'sales.get': () => sale,
    'tickets.preview': () => ({ html: '<p>ticket</p>' }),
    'cash.current': () => {
      if (current instanceof Error) throw current
      return current
    }
  })
  render_(<SalesPage navigate={() => {}} />, ['sales.create', 'sales.cancel', 'sales.refund', 'reports.global'])
  fireEvent.change(screen.getByLabelText('Buscar venta por folio'), { target: { value: '7' } })
  fireEvent.click(screen.getByRole('button', { name: /Buscar/ }))
  await screen.findByRole('button', { name: /Devolución/ })
}

describe('UX-S3-001: Cancelar venta solo en la caja abierta', () => {
  it('venta de la caja abierta: se ofrecen Cancelar venta y Devolución', async () => {
    await openSale(SALE, { ...REGISTER, id: 1 })
    expect(screen.getByRole('button', { name: /Cancelar venta/ })).toBeTruthy()
  })

  it('venta de una caja cerrada: solo Devolución', async () => {
    await openSale({ ...SALE, cashRegisterId: 2 }, { ...REGISTER, id: 1 })
    expect(screen.queryByRole('button', { name: /Cancelar venta/ })).toBeNull()
  })

  it('sin caja abierta o si no se puede consultar: no se ofrece cancelar', async () => {
    await openSale(SALE, null)
    expect(screen.queryByRole('button', { name: /Cancelar venta/ })).toBeNull()
    cleanup()
    await openSale(SALE, new Error('sin acceso'))
    expect(screen.queryByRole('button', { name: /Cancelar venta/ })).toBeNull()
  })

  it('una venta ya devuelta en parte no se cancela aunque sea de la caja abierta', async () => {
    await openSale({ ...SALE, status: 'partially_refunded', lines: [{ ...SALE.lines[0]!, qtyRefunded: 1, refundedAmount: 500 }] }, { ...REGISTER, id: 1 })
    expect(screen.queryByRole('button', { name: /Cancelar venta/ })).toBeNull()
  })
})

const EMPTY_REPORT: SalesReportDto = {
  from: '2026-12-01',
  to: '2026-12-10',
  timezone: 'America/Mexico_City',
  userId: null,
  userName: null,
  totals: { salesCount: 0, gross: 0, discounts: 0, refunds: 0, net: 0, cost: 0, profit: 0, cancelledCount: 0, cancelledTotal: 0, wasteCost: 0 },
  byDay: [],
  byCashier: [{ userId: 9, userName: 'Cajero del periodo', salesCount: 1, gross: 0, discounts: 0, refunds: 0, net: 0, cost: 0, profit: 0, averageTicket: 0 }],
  topProducts: [],
  topProductsTotal: 0,
  byPayment: [],
  registers: []
}

describe('UX-S3-002: cajeros precargados en Reportes', () => {
  const USERS = [
    { id: 2, fullName: 'Ana Vendedora' },
    { id: 3, fullName: 'Beto Cajero' }
  ]

  it('con reports.global y users.view: el selector tiene a los usuarios desde el inicio y suma los del reporte', async () => {
    const { calls } = installFakeApi({ 'users.list': () => USERS, 'reports.sales': () => EMPTY_REPORT })
    render_(<ReportsPage navigate={() => {}} />, ['reports.global', 'users.view'])
    expect(await screen.findByRole('option', { name: 'Ana Vendedora' })).toBeTruthy()
    expect(screen.getByRole('option', { name: 'Beto Cajero' })).toBeTruthy()
    expect(calls.filter((c) => c.path === 'reports.sales')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: /Consultar/ }))
    expect(await screen.findByRole('option', { name: 'Cajero del periodo' })).toBeTruthy()
    expect(screen.getAllByRole('option')).toHaveLength(4)
  })

  it('sin users.view no consulta usuarios; si la consulta falla, la pantalla sigue funcionando', async () => {
    const first = installFakeApi({ 'reports.sales': () => EMPTY_REPORT })
    render_(<ReportsPage navigate={() => {}} />, ['reports.global'])
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1))
    expect(first.calls.some((c) => c.path === 'users.list')).toBe(false)
    cleanup()

    installFakeApi({
      'users.list': () => {
        throw new Error('sin permiso')
      },
      'reports.sales': () => EMPTY_REPORT
    })
    render_(<ReportsPage navigate={() => {}} />, ['reports.global', 'users.view'])
    fireEvent.click(screen.getByRole('button', { name: /Consultar/ }))
    expect(await screen.findByRole('option', { name: 'Cajero del periodo' })).toBeTruthy()
    expect(screen.queryByText('sin permiso')).toBeNull()
  })

  it('reports.own con users.view: no hay selector ni consulta de usuarios', async () => {
    const { calls } = installFakeApi({ 'users.list': () => USERS })
    render_(<ReportsPage navigate={() => {}} />, ['reports.own', 'users.view'])
    await waitFor(() => expect(screen.getByRole('button', { name: /Consultar/ })).toBeTruthy())
    expect(screen.queryByLabelText('Cajero')).toBeNull()
    expect(calls.some((c) => c.path === 'users.list')).toBe(false)
  })
})

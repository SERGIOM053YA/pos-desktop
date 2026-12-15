// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { PermissionKey } from '@shared/permissions'
import type { AuditEntryDto, SalesReportDto } from '@shared/types'
import { SessionProvider } from '@/app/session'
import { AuditPage, auditCsv, toQuery } from '@/pages/audit/AuditPage'
import { localDate, monthStart, ReportsPage, salesReportCsv } from '@/pages/reports/ReportsPage'
import { installFakeApi, SESSION } from './fake-api'

afterEach(() => cleanup())

const figures = { salesCount: 2, gross: 52500, discounts: 0, refunds: 11500, net: 41000, cost: 35000, profit: 6000 }

const REPORT: SalesReportDto = {
  from: '2026-12-01',
  to: '2026-12-10',
  timezone: 'America/Mexico_City',
  userId: null,
  userName: null,
  totals: { ...figures, cancelledCount: 1, cancelledTotal: 2500, wasteCost: 6000 },
  byDay: [{ day: '2026-12-09', ...figures }],
  byCashier: [
    { userId: 2, userName: 'Ana Vendedora', ...figures, averageTicket: 26250 },
    { userId: 1, userName: 'Dueño', ...figures, salesCount: 0, averageTicket: 0 }
  ],
  topProducts: [{ productId: 7, productName: 'Jamón de pavo', factor: 1000, baseUnit: 'g', qty: 2000, net: 36000, cost: 32000, profit: 4000 }],
  topProductsTotal: 1,
  byPayment: [
    { method: 'cash', confirmed: 52500, pending: 0, refunds: 2500 },
    { method: 'transfer', confirmed: 0, pending: 1000, refunds: 9000 }
  ],
  registers: [
    {
      id: 1,
      openedAt: '2026-12-09T15:00:00.000Z',
      closedAt: '2026-12-10T02:00:00.000Z',
      openedByName: 'Dueño',
      closedByName: 'Dueño',
      expectedCash: 60000,
      countedCash: 59500,
      difference: -500,
      totalSales: 52500,
      status: 'closed',
      openingAmount: 10000,
      cashSales: 52500,
      transferSales: 0,
      movementsIn: 0,
      movementsOut: 0,
      cashRefunds: 2500,
      salesCount: 2,
      expectedCashNow: 60000
    }
  ]
}

const ENTRY: AuditEntryDto = {
  id: 9,
  createdAt: '2026-12-10T18:00:00.000Z',
  userId: 2,
  userName: 'Ana Vendedora',
  authorizedByName: 'Gerente',
  action: 'sale.cancelled',
  module: 'sales',
  entity: 'sales',
  entityId: 5,
  oldData: { status: 'completed' },
  newData: { status: 'cancelled' },
  reason: 'Error de captura'
}

function renderWith(node: React.ReactNode, permissions: PermissionKey[]) {
  return render(<SessionProvider initial={{ ...SESSION, permissions }}>{node}</SessionProvider>)
}

describe('utilidades de reportes', () => {
  it('fecha local, inicio de mes y CSV por secciones', () => {
    expect(localDate(new Date('2026-12-10T05:30:00.000Z'), 'America/Mexico_City')).toBe('2026-12-09')
    expect(monthStart('2026-12-09')).toBe('2026-12-01')
    const lines = salesReportCsv(REPORT).slice(1).split('\r\n')
    expect(lines[0]).toBe('Periodo,2026-12-01,2026-12-10')
    expect(lines).toContain('2,525,0,115,410,350,60,1,25,60')
    expect(lines).toContain('Jamón de pavo,2,kg,360,320,40')
    expect(lines).toContain('Transferencia,0,10,90')
  })

  it('consulta de auditoría y CSV con datos JSON', () => {
    expect(toQuery({ from: '', to: '2026-12-10', userId: '3', module: '', action: 'cancel' })).toEqual({
      from: null,
      to: '2026-12-10',
      userId: 3,
      module: null,
      action: 'cancel'
    })
    const csv = auditCsv([ENTRY, { ...ENTRY, id: 1, userName: null, oldData: null, authorizedByName: null, reason: null, entityId: null }])
    const lines = csv.slice(1).split('\r\n')
    expect(lines[1]).toBe('2026-12-10T18:00:00.000Z,Ana Vendedora,Gerente,sales,sale.cancelled,sales,5,Error de captura,"{""status"":""completed""}","{""status"":""cancelled""}"')
    expect(lines[2]).toBe('2026-12-10T18:00:00.000Z,Sistema,,sales,sale.cancelled,sales,,,,"{""status"":""cancelled""}"')
  })
})

describe('ReportsPage', () => {
  it('global: consulta, muestra totales y tablas, filtra por cajero y exporta', async () => {
    const { calls } = installFakeApi({
      'reports.sales': () => REPORT,
      'reports.saveCsv': () => 'C:\\Docs\\ventas.csv'
    })
    renderWith(<ReportsPage navigate={() => {}} />, ['reports.global'])
    expect(screen.getByText('Elige el periodo y presiona Consultar.')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Desde'), { target: { value: '2026-12-01' } })
    fireEvent.change(screen.getByLabelText('Hasta'), { target: { value: '2026-12-10' } })
    fireEvent.click(screen.getByRole('button', { name: /Consultar/ }))
    expect(await screen.findByText('Productos más vendidos')).toBeTruthy()
    expect(calls.find((c) => c.path === 'reports.sales')!.input).toEqual({ from: '2026-12-01', to: '2026-12-10', userId: null, topProducts: 500 })
    expect(screen.getByText('Jamón de pavo')).toBeTruthy()
    expect(screen.getByText('2 kg')).toBeTruthy()
    expect(screen.getByText('Cortes de caja')).toBeTruthy()
    // El selector de cajero se llena con los cajeros del periodo.
    fireEvent.change(screen.getByLabelText('Cajero'), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: /Consultar/ }))
    await waitFor(() => expect(calls.filter((c) => c.path === 'reports.sales')).toHaveLength(2))
    expect(calls.filter((c) => c.path === 'reports.sales')[1]!.input).toMatchObject({ userId: 2 })
    fireEvent.click(screen.getByRole('button', { name: /Exportar CSV/ }))
    expect(await screen.findByText('Reporte guardado en C:\\Docs\\ventas.csv')).toBeTruthy()
    const save = calls.find((c) => c.path === 'reports.saveCsv')!.input as { suggestedName: string; report: string }
    expect(save).toMatchObject({ suggestedName: 'ventas-2026-12-01-a-2026-12-10.csv', report: 'sales' })
  })

  it('reports.own: sin selector de cajero ni cortes; muestra errores', async () => {
    let fail = false
    installFakeApi({
      'reports.sales': () => {
        if (fail) throw new Error('El periodo no puede superar un año')
        return { ...REPORT, userId: 1, userName: 'Dueño', registers: [], topProducts: [] }
      }
    })
    renderWith(<ReportsPage navigate={() => {}} />, ['reports.own'])
    expect(screen.queryByLabelText('Cajero')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Consultar/ }))
    expect(await screen.findByText('Sin productos vendidos.')).toBeTruthy()
    expect(screen.queryByText('Cortes de caja')).toBeNull()
    expect(screen.queryByText('Por cajero')).toBeNull()
    fail = true
    fireEvent.click(screen.getByRole('button', { name: /Consultar/ }))
    expect(await screen.findByText('El periodo no puede superar un año')).toBeTruthy()
  })
})

describe('AuditPage', () => {
  it('lista, filtra, pagina, muestra el detalle y exporta', async () => {
    const { calls } = installFakeApi({
      'audit.filters': () => ({ users: [{ id: 2, name: 'Ana Vendedora' }], modules: ['sales', 'cash'] }),
      'audit.list': (input) => {
        const q = input as { limit: number; offset: number }
        if (q.limit === 1000) return { items: [ENTRY], total: 1200 }
        return { items: [{ ...ENTRY, id: 100 - q.offset }], total: 120 }
      },
      'reports.saveCsv': () => 'C:\\Docs\\auditoria.csv'
    })
    renderWith(<AuditPage navigate={() => {}} />, ['audit.view'])
    expect(await screen.findByText('1–50 de 120')).toBeTruthy()
    expect(screen.getByText('Autorizó: Gerente')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Siguiente' }))
    expect(await screen.findByText('51–100 de 120')).toBeTruthy()
    // Filtros: vuelve a la primera página.
    await screen.findByRole('option', { name: 'Ana Vendedora' })
    fireEvent.change(screen.getByLabelText('Usuario'), { target: { value: '2' } })
    fireEvent.change(screen.getByLabelText('Módulo'), { target: { value: 'sales' } })
    fireEvent.change(screen.getByLabelText('Acción contiene'), { target: { value: 'cancel' } })
    fireEvent.click(screen.getByRole('button', { name: /Buscar/ }))
    await waitFor(() => expect(calls.at(-1)!.input).toMatchObject({ userId: 2, module: 'sales', action: 'cancel', offset: 0, limit: 50 }))
    expect(await screen.findByText('1–50 de 120')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Anterior' }))
    // Detalle con el JSON antes/después.
    fireEvent.click(screen.getByRole('button', { name: /Ver detalle/ }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/"cancelled"/)).toBeTruthy()
    expect(within(dialog).getByText('Error de captura')).toBeTruthy()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    // Exportación con aviso de tope.
    fireEvent.click(screen.getByRole('button', { name: /Exportar CSV/ }))
    expect(await screen.findByText(/Se exportaron los 1 registros más recientes de 1200/)).toBeTruthy()
    expect(calls.find((c) => c.path === 'reports.saveCsv')!.input).toMatchObject({ suggestedName: 'auditoria.csv', report: 'audit' })
    // Limpiar.
    fireEvent.click(screen.getByRole('button', { name: 'Limpiar' }))
    await waitFor(() => expect(calls.at(-1)!.input).toMatchObject({ userId: null, module: null, action: null }))
  })

  it('sin registros: mensaje vacío y exportación deshabilitada', async () => {
    installFakeApi({ 'audit.list': () => ({ items: [], total: 0 }), 'audit.filters': () => ({ users: [], modules: [] }) })
    renderWith(<AuditPage navigate={() => {}} />, ['audit.view'])
    expect(await screen.findByText('No hay registros con esos filtros.')).toBeTruthy()
    expect(screen.getByText('Sin registros')).toBeTruthy()
    expect((screen.getByRole('button', { name: /Exportar CSV/ }) as HTMLButtonElement).disabled).toBe(true)
  })
})

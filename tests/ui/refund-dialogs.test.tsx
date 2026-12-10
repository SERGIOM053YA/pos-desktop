// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SaleDto, SaleLineDto } from '@shared/types'
import { ApiError } from '@/lib/api'
import { CancelSaleDialog, parseRefundQty, RefundDialog } from '@/pages/sales/RefundDialogs'

afterEach(() => cleanup())

const line = (over: Partial<SaleLineDto>): SaleLineDto => ({
  id: 1,
  productId: 1,
  productName: 'Jabón',
  qty: 3,
  factor: 1,
  baseUnit: 'piece',
  unitPrice: 334,
  priceType: 'retail',
  discountAmount: 2,
  lineTotal: 1000,
  qtyRefunded: 0,
  refundedAmount: 0,
  ...over
})

const SALE: SaleDto = {
  id: 7,
  folio: 'V-000007',
  status: 'completed',
  cashRegisterId: 1,
  userId: 1,
  userName: 'Cajero',
  subtotal: 46000,
  discountTotal: 0,
  total: 46000,
  paid: 46000,
  collected: 46000,
  balanceDue: 0,
  hasPendingTransfer: false,
  itemCount: 2,
  createdAt: '2026-12-10T15:00:00.000Z',
  completedAt: '2026-12-10T15:00:00.000Z',
  authorizedByName: null,
  lines: [
    line({}),
    line({ id: 2, productName: 'Jamón', qty: 2500, factor: 1000, baseUnit: 'g', unitPrice: 18000, discountAmount: 0, lineTotal: 45000, qtyRefunded: 1000, refundedAmount: 18000 })
  ],
  payments: [
    {
      id: 1,
      saleId: 7,
      saleFolio: 'V-000007',
      method: 'cash',
      amount: 46000,
      receivedAmount: 50000,
      changeAmount: 4000,
      bankReference: null,
      transferAt: null,
      status: 'confirmed',
      registeredByName: 'Cajero',
      verifiedByName: null,
      verifiedAt: null,
      createdAt: '2026-12-10T15:00:00.000Z'
    }
  ],
  cancelledAt: null,
  cancelledByName: null,
  cancelReason: null,
  refundedTotal: 18000,
  refunds: []
}

describe('parseRefundQty', () => {
  it('convierte a unidad base y valida contra lo que queda por devolver', () => {
    const jamon = SALE.lines[1]!
    expect(parseRefundQty(jamon, '')).toBeNull()
    expect(parseRefundQty(jamon, '0.5')).toBe(500)
    expect(parseRefundQty(jamon, '1.5')).toBe(1500)
    expect(parseRefundQty(jamon, '1.501')).toBe('invalid')
    expect(parseRefundQty(jamon, '0')).toBe('invalid')
    expect(parseRefundQty(jamon, 'abc')).toBe('invalid')
  })
})

describe('RefundDialog', () => {
  it('calcula el importe, pide autorización si hace falta y reintenta con credenciales', async () => {
    const onRefund = vi
      .fn()
      .mockRejectedValueOnce(new ApiError('AUTHORIZATION_REQUIRED', 'Se requiere autorización de un administrador para registrar la devolución'))
      .mockResolvedValueOnce({})
    const onDone = vi.fn()
    render(<RefundDialog sale={SALE} open onClose={() => {}} onRefund={onRefund} onDone={onDone} />)
    const dialog = await screen.findByRole('dialog')
    const submit = within(dialog).getByRole('button', { name: 'Registrar devolución' }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)

    fireEvent.change(within(dialog).getByLabelText('Cantidad a devolver de Jabón'), { target: { value: '1' } })
    // Jamón: «Todo» llena lo que queda (1.5 kg) y entrega el saldo exacto de la línea.
    fireEvent.click(within(dialog).getAllByRole('button', { name: 'Todo' })[1]!)
    fireEvent.click(within(dialog).getByLabelText('Regresa a inventario Jamón'))
    fireEvent.change(within(dialog).getByLabelText('Motivo'), { target: { value: 'Producto dañado' } })
    expect(within(dialog).getByText('$3.33')).toBeTruthy()
    expect(within(dialog).getByText('$270.00')).toBeTruthy()
    expect(within(dialog).getByText('$273.33')).toBeTruthy()

    fireEvent.click(submit)
    const auth = await screen.findByRole('dialog', { name: 'Autorización requerida' })
    fireEvent.change(within(auth).getByLabelText('Usuario que autoriza'), { target: { value: 'gerente' } })
    fireEvent.change(within(auth).getByLabelText('Contraseña'), { target: { value: 'Temporal123' } })
    fireEvent.click(within(auth).getByRole('button', { name: 'Autorizar devolución' }))

    await waitFor(() => expect(onDone).toHaveBeenCalled())
    expect(onRefund).toHaveBeenLastCalledWith({
      lines: [
        { saleDetailId: 1, qty: 1, restock: true },
        { saleDetailId: 2, qty: 1500, restock: false }
      ],
      method: 'cash',
      reason: 'Producto dañado',
      authorization: { username: 'gerente', password: 'Temporal123' }
    })
  })

  it('cantidades mayores a lo que queda bloquean el registro y muestran aviso', async () => {
    render(<RefundDialog sale={SALE} open onClose={() => {}} onRefund={vi.fn()} onDone={vi.fn()} />)
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Cantidad a devolver de Jabón'), { target: { value: '4' } })
    fireEvent.change(within(dialog).getByLabelText('Motivo'), { target: { value: 'Prueba' } })
    expect(within(dialog).getByText(/no pueden superar/)).toBeTruthy()
    expect((within(dialog).getByRole('button', { name: 'Registrar devolución' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('CancelSaleDialog', () => {
  it('exige motivo, muestra el efectivo a entregar y reporta errores de negocio', async () => {
    const onCancel = vi.fn().mockRejectedValueOnce(new ApiError('CONFLICT', 'Solo se cancela en la misma sesión de caja.'))
    render(<CancelSaleDialog sale={SALE} open onClose={() => {}} onCancel={onCancel} onDone={vi.fn()} />)
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/Entrega al cliente \$460\.00 en efectivo/)).toBeTruthy()
    const button = within(dialog).getByRole('button', { name: 'Cancelar venta' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    fireEvent.change(within(dialog).getByLabelText('Motivo'), { target: { value: 'Error de captura' } })
    fireEvent.click(button)
    expect(await within(dialog).findByText('Solo se cancela en la misma sesión de caja.')).toBeTruthy()
    expect(onCancel).toHaveBeenCalledWith({ reason: 'Error de captura', authorization: null })
  })
})

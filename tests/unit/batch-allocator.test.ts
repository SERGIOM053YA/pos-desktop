import { describe, expect, it } from 'vitest'
import { allocateBatches, isExpired, type AllocatableBatch } from '../../electron/services/batch-allocator'
import { AppError } from '../../electron/services/errors'

const TODAY = '2026-12-09'

const batch = (over: Partial<AllocatableBatch> & { id: number }): AllocatableBatch => ({
  qtyAvailable: 10,
  unitCost: 100,
  receivedAt: '2026-12-01T10:00:00.000Z',
  expiresAt: null,
  status: 'active',
  ...over
})

describe('isExpired', () => {
  it('caduca hoy todavía es vendible; ayer ya no', () => {
    expect(isExpired('2026-12-09', TODAY)).toBe(false)
    expect(isExpired('2026-12-08', TODAY)).toBe(true)
    expect(isExpired(null, TODAY)).toBe(false)
  })
})

describe('allocateBatches', () => {
  it('FEFO: consume primero el que caduca antes aunque haya llegado después (CA-009)', () => {
    const batches = [
      batch({ id: 1, expiresAt: '2027-01-20', receivedAt: '2026-11-01T00:00:00.000Z' }),
      batch({ id: 2, expiresAt: '2026-12-15', receivedAt: '2026-12-05T00:00:00.000Z' })
    ]
    expect(allocateBatches(batches, 4, TODAY)).toEqual([{ batchId: 2, qty: 4, unitCost: 100 }])
  })

  it('reparte entre varios lotes cuando uno no alcanza', () => {
    const batches = [
      batch({ id: 1, expiresAt: '2026-12-20', qtyAvailable: 3, unitCost: 90 }),
      batch({ id: 2, expiresAt: '2026-12-30', qtyAvailable: 10, unitCost: 110 })
    ]
    expect(allocateBatches(batches, 5, TODAY)).toEqual([
      { batchId: 1, qty: 3, unitCost: 90 },
      { batchId: 2, qty: 2, unitCost: 110 }
    ])
  })

  it('FIFO para no perecederos: el más antiguo primero y, a igual fecha, el id menor', () => {
    const batches = [
      batch({ id: 3, receivedAt: '2026-12-02T00:00:00.000Z' }),
      batch({ id: 2, receivedAt: '2026-12-01T00:00:00.000Z' }),
      batch({ id: 1, receivedAt: '2026-12-02T00:00:00.000Z' })
    ]
    const result = allocateBatches(batches, 25, TODAY)
    expect(result.map((a) => a.batchId)).toEqual([2, 1, 3])
    expect(result.map((a) => a.qty)).toEqual([10, 10, 5])
  })

  it('los lotes sin caducidad van después de los que sí caducan', () => {
    const batches = [batch({ id: 1, expiresAt: null }), batch({ id: 2, expiresAt: '2027-06-01' })]
    expect(allocateBatches(batches, 1, TODAY)[0]!.batchId).toBe(2)
  })

  it('nunca usa un lote caducado, agotado o dado de baja (RN-019)', () => {
    const batches = [
      batch({ id: 1, expiresAt: '2026-12-01', qtyAvailable: 100 }),
      batch({ id: 2, status: 'depleted', qtyAvailable: 0 }),
      batch({ id: 3, status: 'written_off', qtyAvailable: 5 }),
      batch({ id: 4, expiresAt: '2026-12-31', qtyAvailable: 2 })
    ]
    expect(allocateBatches(batches, 2, TODAY)).toEqual([{ batchId: 4, qty: 2, unitCost: 100 }])
  })

  it('lanza INSUFFICIENT_STOCK si lo vigente no alcanza, aunque lo caducado sí', () => {
    const batches = [batch({ id: 1, expiresAt: '2026-12-01', qtyAvailable: 100 }), batch({ id: 2, qtyAvailable: 2 })]
    try {
      allocateBatches(batches, 3, TODAY)
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(AppError)
      expect((e as AppError).code).toBe('INSUFFICIENT_STOCK')
    }
  })

  it('rechaza cantidades no válidas', () => {
    expect(() => allocateBatches([batch({ id: 1 })], 0, TODAY)).toThrow(AppError)
    expect(() => allocateBatches([batch({ id: 1 })], 1.5, TODAY)).toThrow(AppError)
  })
})

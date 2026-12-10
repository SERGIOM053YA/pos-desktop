import { AppError } from './errors'

export interface AllocatableBatch {
  id: number
  qtyAvailable: number
  unitCost: number
  receivedAt: string
  /** YYYY-MM-DD o null. */
  expiresAt: string | null
  status: 'active' | 'depleted' | 'written_off'
}

export interface Allocation {
  batchId: number
  qty: number
  unitCost: number
}

/** Un lote está caducado si su fecha de caducidad es anterior a hoy (caduca hoy = aún vendible). */
export function isExpired(expiresAt: string | null, today: string): boolean {
  return expiresAt !== null && expiresAt < today
}

/**
 * Orden de consumo (RN-008): primero los que caducan antes (FEFO), los sin caducidad al final;
 * a igual caducidad, el más antiguo (FIFO) y después el id. Para no perecederos todos tienen
 * caducidad nula, así que el orden resulta FIFO puro.
 */
export function compareForConsumption(a: AllocatableBatch, b: AllocatableBatch): number {
  if (a.expiresAt !== b.expiresAt) {
    if (a.expiresAt === null) return 1
    if (b.expiresAt === null) return -1
    return a.expiresAt < b.expiresAt ? -1 : 1
  }
  if (a.receivedAt !== b.receivedAt) return a.receivedAt < b.receivedAt ? -1 : 1
  return a.id - b.id
}

/**
 * Reparte `qtyNeeded` (unidad base) entre lotes activos y vigentes. Excluye caducados (RN-019).
 * Lanza INSUFFICIENT_STOCK si no alcanza, sin asignar nada parcialmente.
 */
export function allocateBatches(batches: AllocatableBatch[], qtyNeeded: number, today: string): Allocation[] {
  if (!Number.isSafeInteger(qtyNeeded) || qtyNeeded <= 0) {
    throw new AppError('VALIDATION', 'La cantidad debe ser un entero mayor que cero')
  }
  const usable = batches
    .filter((b) => b.status === 'active' && b.qtyAvailable > 0 && !isExpired(b.expiresAt, today))
    .sort(compareForConsumption)
  const available = usable.reduce((sum, b) => sum + b.qtyAvailable, 0)
  if (available < qtyNeeded) {
    throw new AppError('INSUFFICIENT_STOCK', `Existencia insuficiente: se requieren ${qtyNeeded} y hay ${available} vigentes`)
  }
  const result: Allocation[] = []
  let remaining = qtyNeeded
  for (const batch of usable) {
    if (remaining === 0) break
    const take = Math.min(batch.qtyAvailable, remaining)
    result.push({ batchId: batch.id, qty: take, unitCost: batch.unitCost })
    remaining -= take
  }
  return result
}

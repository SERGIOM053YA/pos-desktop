import { createContext, useContext } from 'react'
import type { CashRegisterDto } from '@shared/types'

export interface CashStatusApi {
  /** La caja pudo cambiar (apertura, corte): el Shell vuelve a consultar `cash.current()`. */
  refresh: () => void
  /**
   * Una pantalla que ya consultó `cash.current()` (el punto de venta) comparte el resultado con el
   * Shell para no repetir la llamada IPC. `'error'` si la consulta falló.
   */
  report: (register: CashRegisterDto | null | 'error') => void
}

/**
 * Comunica las pantallas de Caja y Punto de venta con el indicador de la barra superior sin consultar
 * en cada render. Fuera del Shell (pruebas de una pantalla aislada) no hace nada.
 */
export const CashStatusContext = createContext<CashStatusApi>({ refresh: () => {}, report: () => {} })

export function useCashStatus(): CashStatusApi {
  return useContext(CashStatusContext)
}

/** Atajo para pantallas que solo avisan que la caja cambió. */
export function useRefreshCashStatus(): () => void {
  return useContext(CashStatusContext).refresh
}

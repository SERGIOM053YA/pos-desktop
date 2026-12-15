import { createContext, useContext } from 'react'

export interface StockAlertsApi {
  /** El inventario pudo cambiar (venta, entrada, ajuste): el Shell vuelve a contar el stock bajo. */
  refresh: () => void
}

/**
 * Bloque 4A · comunica las pantallas con el contador de stock bajo de la barra superior. Fuera del Shell
 * (pruebas de una pantalla aislada) no hace nada.
 */
export const StockAlertsContext = createContext<StockAlertsApi>({ refresh: () => {} })

export function useStockAlerts(): StockAlertsApi {
  return useContext(StockAlertsContext)
}

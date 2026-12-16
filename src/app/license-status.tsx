import { createContext, useContext } from 'react'

/** Bloque 4C: las pantallas avisan al Shell que la licencia cambió (p. ej. tras activarla) para refrescar el aviso. */
export const LicenseStatusContext = createContext<{ refresh: () => void }>({ refresh: () => {} })

export const useLicenseStatus = () => useContext(LicenseStatusContext)

/** BE-002: tiempo máximo que se espera la respuesta del controlador de impresión. */
export const PRINT_TIMEOUT_MS = 20_000

export class PrintTimeoutError extends Error {
  constructor(ms: number) {
    super(`La impresora no respondió en ${Math.round(ms / 1000)} s. Revisa que esté encendida y con papel.`)
    this.name = 'PrintTimeoutError'
  }
}

/**
 * Envuelve una operación basada en callback (como `webContents.print`) y la rechaza si no
 * responde a tiempo. El callback que llegue tarde se ignora: la promesa se resuelve una sola vez.
 */
export function runWithTimeout(
  start: (resolve: () => void, reject: (error: Error) => void) => void,
  ms: number = PRINT_TIMEOUT_MS
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new PrintTimeoutError(ms))
    }, ms)
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    try {
      start(
        () => finish(resolve),
        (error) => finish(() => reject(error))
      )
    } catch (error) {
      finish(() => reject(error instanceof Error ? error : new Error(String(error))))
    }
  })
}

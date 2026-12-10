import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PRINT_TIMEOUT_MS, PrintTimeoutError, runWithTimeout } from '../../electron/printing/print-timeout'

describe('BE-002: impresión con tiempo límite', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('el límite por defecto es de 20 s', () => {
    expect(PRINT_TIMEOUT_MS).toBe(20_000)
  })

  it('si el controlador nunca responde, rechaza con PrintTimeoutError al vencer el plazo', async () => {
    const p = runWithTimeout(() => {
      // Spooler colgado: el callback nunca llega.
    })
    const outcome = p.then(
      () => 'resuelta',
      (e: unknown) => e
    )
    await vi.advanceTimersByTimeAsync(19_999)
    let settled = false
    void outcome.then(() => (settled = true))
    await Promise.resolve()
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const err = await outcome
    expect(err).toBeInstanceOf(PrintTimeoutError)
    expect((err as Error).message).toContain('20 s')
  })

  it('resuelve si el controlador responde a tiempo y cancela el temporizador', async () => {
    const p = runWithTimeout((resolve) => setTimeout(resolve, 500), 1000)
    await vi.advanceTimersByTimeAsync(500)
    await expect(p).resolves.toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('propaga el error del controlador y una respuesta tardía se ignora', async () => {
    let late: (() => void) | undefined
    const p = runWithTimeout((_resolve, reject) => {
      reject(new Error('No se pudo imprimir: Printer offline'))
    }, 1000)
    await expect(p).rejects.toThrow('Printer offline')

    const q = runWithTimeout((resolve) => {
      late = resolve
    }, 1000)
    const assertion = expect(q).rejects.toBeInstanceOf(PrintTimeoutError)
    await vi.advanceTimersByTimeAsync(1000)
    await assertion
    expect(() => late?.()).not.toThrow()
  })

  it('una excepción síncrona al iniciar la impresión se convierte en rechazo', async () => {
    await expect(
      runWithTimeout(() => {
        throw new Error('webContents destruido')
      }, 1000)
    ).rejects.toThrow('webContents destruido')
    await expect(
      runWithTimeout(() => {
        throw 'texto'
      }, 1000)
    ).rejects.toThrow('texto')
  })
})

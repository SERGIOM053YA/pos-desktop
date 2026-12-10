import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACTIVITY_EVENTS, startIdleWatch, type IdleWatchDeps } from '../../src/app/idle'

/** FE-002: conducta del vigilante de inactividad con temporizadores falsos. */
function setup(minutes: number, overrides: Partial<IdleWatchDeps> = {}) {
  const listeners = new Map<string, () => void>()
  const removed: string[] = []
  const ping = vi.fn(async () => null)
  const sessionEnded = vi.fn(async () => false)
  const onExpired = vi.fn()
  const stop = startIdleWatch({
    minutes,
    target: {
      addEventListener: (type, fn) => listeners.set(type, fn),
      removeEventListener: (type) => removed.push(type)
    },
    setInterval: (fn, ms) => setInterval(fn, ms) as unknown as number,
    clearInterval: (id) => clearInterval(id),
    ping,
    sessionEnded,
    onExpired,
    ...overrides
  })
  const activity = () => listeners.get('mousemove')!()
  return { stop, activity, ping, sessionEnded, onExpired, listeners, removed }
}

describe('FE-002: startIdleWatch', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('con 1 minuto de límite, la actividad llega a Main cada 20 s (antes de que expire)', async () => {
    const w = setup(1)
    expect([...w.listeners.keys()]).toEqual([...ACTIVITY_EVENTS])
    w.activity()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(w.ping).toHaveBeenCalledTimes(1)
    // Sin actividad nueva no se vuelve a avisar.
    await vi.advanceTimersByTimeAsync(20_000)
    expect(w.ping).toHaveBeenCalledTimes(1)
    // Actividad constante: al menos 2 avisos por minuto.
    for (let i = 0; i < 6; i++) {
      w.activity()
      await vi.advanceTimersByTimeAsync(10_000)
    }
    expect(w.ping.mock.calls.length).toBeGreaterThanOrEqual(3)
    w.stop()
  })

  it('cierra la sesión en la interfaz cuando Main dice que expiró', async () => {
    const w = setup(1, { sessionEnded: vi.fn(async () => true) })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(w.onExpired).toHaveBeenCalledTimes(1)
    w.stop()
  })

  it('un fallo de IPC en la verificación no deja promesas rechazadas sin capturar y se reintenta', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    const sessionEnded = vi
      .fn<() => Promise<boolean>>()
      .mockRejectedValueOnce(new Error('IPC caído'))
      .mockResolvedValueOnce(true)
    const w = setup(1, { sessionEnded })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(w.onExpired).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(w.onExpired).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(0)
    process.off('unhandledRejection', unhandled)
    expect(unhandled).not.toHaveBeenCalled()
    w.stop()
  })

  it('si el ping falla, conserva la actividad y reintenta en el siguiente intervalo', async () => {
    const ping = vi.fn<() => Promise<unknown>>().mockRejectedValueOnce(new Error('x')).mockResolvedValue(null)
    const w = setup(1, { ping })
    w.activity()
    await vi.advanceTimersByTimeAsync(20_000)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(ping).toHaveBeenCalledTimes(2)
    w.stop()
  })

  it('al detenerse quita los listeners y los temporizadores', async () => {
    const w = setup(30)
    w.stop()
    expect(w.removed).toEqual([...ACTIVITY_EVENTS])
    w.activity()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(w.ping).not.toHaveBeenCalled()
    expect(w.sessionEnded).not.toHaveBeenCalled()
  })
})

/**
 * FE-002: vigilante de inactividad del Renderer, sin dependencias de React ni del DOM real para
 * poder probarlo con temporizadores falsos. La inactividad se mide en Main; aquí solo se avisa de
 * actividad y se pregunta periódicamente si la sesión sigue viva.
 */

/** El aviso de actividad debe llegar varias veces dentro del límite; con 1 minuto, cada 20 s. */
export function pingIntervalMs(minutes: number): number {
  return Math.min(30_000, Math.max(5_000, Math.floor((minutes * 60_000) / 3)))
}

/** Cada cuánto se pregunta al Main Process si la sesión sigue viva. */
export function checkIntervalMs(minutes: number): number {
  return Math.min(60_000, Math.max(15_000, Math.floor((minutes * 60_000) / 4)))
}

export const ACTIVITY_EVENTS = ['keydown', 'mousedown', 'mousemove', 'wheel', 'touchstart'] as const

export interface IdleWatchDeps {
  minutes: number
  /** Normalmente `window`. */
  target: {
    addEventListener(type: string, listener: () => void, options?: { passive: boolean }): void
    removeEventListener(type: string, listener: () => void): void
  }
  setInterval(fn: () => void, ms: number): number
  clearInterval(id: number): void
  /** Avisa actividad a Main (`auth.ping`). */
  ping(): Promise<unknown>
  /** Devuelve true si Main dice que ya no hay sesión. Puede rechazar. */
  sessionEnded(): Promise<boolean>
  onExpired(): void
}

/** Arranca el vigilante y devuelve la función que lo detiene. */
export function startIdleWatch(deps: IdleWatchDeps): () => void {
  let active = false
  const mark = () => {
    active = true
  }
  for (const e of ACTIVITY_EVENTS) deps.target.addEventListener(e, mark, { passive: true })

  const ping = deps.setInterval(() => {
    if (!active) return
    active = false
    deps.ping().catch(() => {
      // Sin respuesta de Main: se conserva la actividad para el siguiente aviso.
      active = true
    })
  }, pingIntervalMs(deps.minutes))

  const check = deps.setInterval(() => {
    void (async () => {
      try {
        if (await deps.sessionEnded()) deps.onExpired()
      } catch {
        // Un fallo puntual de IPC no deja una promesa rechazada sin capturar; se reintenta luego.
      }
    })()
  }, checkIntervalMs(deps.minutes))

  return () => {
    for (const e of ACTIVITY_EVENTS) deps.target.removeEventListener(e, mark)
    deps.clearInterval(ping)
    deps.clearInterval(check)
  }
}

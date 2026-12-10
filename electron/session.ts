import type { Clock } from './lib/time'

/**
 * Sesión del usuario: vive solo en el Main Process (riesgo 22). El Renderer nunca envía
 * user_id ni rol; cada llamada IPC toma la identidad de aquí.
 * Una sola terminal → una sola sesión a la vez.
 */
export class SessionManager {
  private userId: number | null = null
  private lastActivity = 0
  private readonly endListeners = new Set<(userId: number) => void>()

  constructor(
    private readonly clock: Clock,
    private readonly idleTimeoutMinutes: () => number
  ) {}

  /**
   * Avisa cada vez que termina la sesión de un usuario: cierre manual, inactividad, usuario desactivado
   * o reemplazo por otro inicio de sesión. Sirve para soltar estado que vive solo durante la sesión.
   */
  onEnd(listener: (userId: number) => void): void {
    this.endListeners.add(listener)
  }

  start(userId: number): void {
    if (this.userId !== null) this.notifyEnd(this.userId)
    this.userId = userId
    this.lastActivity = this.clock.now().getTime()
  }

  end(): number | null {
    const previous = this.userId
    this.userId = null
    if (previous !== null) this.notifyEnd(previous)
    return previous
  }

  private notifyEnd(userId: number): void {
    for (const listener of this.endListeners) listener(userId)
  }

  /** Registra actividad del usuario (cualquier llamada IPC o el ping del Renderer). */
  touch(): void {
    if (this.userId !== null) this.lastActivity = this.clock.now().getTime()
  }

  isIdle(): boolean {
    if (this.userId === null) return false
    return this.clock.now().getTime() - this.lastActivity > this.idleTimeoutMinutes() * 60_000
  }

  /** Usuario actual, sin tocar la actividad. */
  peek(): number | null {
    return this.userId
  }
}

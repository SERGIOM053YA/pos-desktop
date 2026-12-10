import type { Clock } from './lib/time'

/**
 * Sesión del usuario: vive solo en el Main Process (riesgo 22). El Renderer nunca envía
 * user_id ni rol; cada llamada IPC toma la identidad de aquí.
 * Una sola terminal → una sola sesión a la vez.
 */
export class SessionManager {
  private userId: number | null = null
  private lastActivity = 0

  constructor(
    private readonly clock: Clock,
    private readonly idleTimeoutMinutes: () => number
  ) {}

  start(userId: number): void {
    this.userId = userId
    this.lastActivity = this.clock.now().getTime()
  }

  end(): number | null {
    const previous = this.userId
    this.userId = null
    return previous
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

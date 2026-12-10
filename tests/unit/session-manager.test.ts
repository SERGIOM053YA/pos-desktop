import { describe, expect, it } from 'vitest'
import { FixedClock } from '../../electron/lib/time'
import { SessionManager } from '../../electron/session'

describe('SessionManager (TEST-001)', () => {
  it('inicia, registra actividad, detecta inactividad y termina', () => {
    const clock = new FixedClock('2026-12-10T18:00:00.000Z')
    let minutes = 1
    const s = new SessionManager(clock, () => minutes)
    expect(s.peek()).toBeNull()
    expect(s.isIdle()).toBe(false)
    s.touch() // sin sesión no hace nada
    s.start(7)
    expect(s.peek()).toBe(7)
    clock.advanceMinutes(0.9)
    s.touch()
    clock.advanceMinutes(0.9)
    expect(s.isIdle()).toBe(false)
    clock.advanceMinutes(0.2)
    expect(s.isIdle()).toBe(true)
    minutes = 5
    expect(s.isIdle()).toBe(false)
    expect(s.end()).toBe(7)
    expect(s.end()).toBeNull()
    expect(s.isIdle()).toBe(false)
  })
})

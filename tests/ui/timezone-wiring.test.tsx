// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { SessionProvider, useSession } from '@/app/session'
import { formatDateTime, getDisplayTimeZone, setDisplayTimeZone } from '@/lib/utils'
import { SettingsPage } from '@/pages/settings/SettingsPage'
import { installFakeApi, SESSION } from './fake-api'

/**
 * N2 (FE-006): la zona horaria del negocio se aplica (a) al arrancar App, antes del primer render
 * con sesión, y (b) en cuanto se guarda la configuración, sin reiniciar sesión.
 * 18:00 UTC = 12:00 en Ciudad de México y 10:00 en Tijuana (diciembre, sin horario de verano).
 */

const INSTANT = '2026-12-10T18:00:00.000Z'
const firstRenders: string[] = []

vi.mock('@/app/Shell', () => ({
  Shell: () => {
    const text = formatDateTime(INSTANT)
    firstRenders.push(text)
    return <span data-testid="shell-when">{text}</span>
  }
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  firstRenders.length = 0
  setDisplayTimeZone('America/Mexico_City')
})

/** `process` de Node sin depender de @types/node en el tsconfig web (jsdom corre sobre Node). */
type Listener = (reason: unknown) => void
const nodeProcess = (globalThis as unknown as { process: { on(e: string, f: Listener): void; off(e: string, f: Listener): void } }).process

const TIJUANA = { ...SESSION, timezone: 'America/Tijuana' }

/** Como las pantallas reales bajo Shell: depende de la sesión, así que se vuelve a pintar al cambiarla. */
function Clock() {
  useSession()
  return <span data-testid="when">{formatDateTime(INSTANT)}</span>
}

describe('N2: SettingsPage refresca la zona horaria al guardar', () => {
  function renderSettings(overrides: Record<string, (input?: unknown) => unknown>) {
    const api = installFakeApi({
      'settings.get': () => DEFAULT_SETTINGS,
      'tickets.printers': () => [],
      ...overrides
    })
    render(
      <SessionProvider initial={SESSION}>
        <SettingsPage navigate={() => {}} />
        <Clock />
      </SessionProvider>
    )
    return api
  }

  it('tras guardar pide la sesión al Main Process y aplica la zona nueva de inmediato', async () => {
    const { calls } = renderSettings({
      'settings.update': () => ({ ...DEFAULT_SETTINGS, 'app.timezone': 'America/Tijuana' }),
      'auth.session': () => TIJUANA
    })
    await screen.findByRole('button', { name: 'Guardar cambios' })
    expect(screen.getByTestId('when').textContent).toMatch(/\b12:00\b/)

    fireEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }))
    await waitFor(() => expect(screen.getByTestId('when').textContent).toMatch(/\b10:00\b/))
    expect(getDisplayTimeZone()).toBe('America/Tijuana')
    // Primero se guarda y después se refresca la sesión (no al revés).
    const paths = calls.map((c) => c.path)
    expect(paths.lastIndexOf('auth.session')).toBeGreaterThan(paths.indexOf('settings.update'))
  })

  it('si guardar falla no se refresca la sesión ni cambia la zona', async () => {
    const { calls } = renderSettings({
      'settings.update': () => {
        throw new Error('disco lleno')
      },
      'auth.session': () => TIJUANA
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Guardar cambios' }))
    await screen.findByText('disco lleno')
    expect(calls.some((c) => c.path === 'auth.session')).toBe(false)
    expect(getDisplayTimeZone()).toBe('America/Mexico_City')
  })

  it('si el refresco de sesión falla, lo guardado se conserva y la pantalla sigue funcionando', async () => {
    const unhandled = vi.fn()
    nodeProcess.on('unhandledRejection', unhandled)
    onTestFinished(() => {
      nodeProcess.off('unhandledRejection', unhandled)
    })
    renderSettings({
      'settings.update': () => ({ ...DEFAULT_SETTINGS, 'app.timezone': 'America/Tijuana' }),
      'auth.session': () => {
        throw new Error('IPC caído')
      }
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Guardar cambios' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Guardar cambios' }).hasAttribute('disabled')).toBe(false))
    expect(getDisplayTimeZone()).toBe('America/Mexico_City')
    expect(screen.getByRole('heading', { name: 'Configuración' })).toBeTruthy()
    // El fallo del refresco no escapa como promesa rechazada sin manejar desde el onClick.
    await new Promise((r) => setTimeout(r, 20))
    expect(unhandled).not.toHaveBeenCalled()
  })
})

describe('N2: App aplica la zona horaria al arrancar', () => {
  it('el primer render con sesión ya usa la zona del negocio', async () => {
    installFakeApi({ 'setup.status': () => ({ required: false }), 'auth.session': () => TIJUANA })
    const { App } = await import('@/app/App')
    render(<App />)
    await screen.findByTestId('shell-when')
    expect(firstRenders[0]).toMatch(/\b10:00\b/)
    expect(getDisplayTimeZone()).toBe('America/Tijuana')
  })

  it('una zona desconocida se ignora y se conserva la predeterminada', async () => {
    installFakeApi({ 'setup.status': () => ({ required: false }), 'auth.session': () => ({ ...SESSION, timezone: 'Marte/Olympus' }) })
    const { App } = await import('@/app/App')
    render(<App />)
    await screen.findByTestId('shell-when')
    expect(firstRenders[0]).toMatch(/\b12:00\b/)
    expect(getDisplayTimeZone()).toBe('America/Mexico_City')
  })
})

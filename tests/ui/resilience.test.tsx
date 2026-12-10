// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionProvider, useSession } from '@/app/session'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { formatDateTime, getDisplayTimeZone, setDisplayTimeZone } from '@/lib/utils'
import { CashPage } from '@/pages/cash/CashPage'
import { installFakeApi, REGISTER, SESSION } from './fake-api'

vi.mock('@/pages/pos/PosPage', () => ({
  PosPage: () => {
    throw new Error('fallo simulado en el punto de venta')
  }
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  setDisplayTimeZone('America/Mexico_City')
})

const boom = { fail: true }
function Boom(): null {
  if (boom.fail) throw new Error('explotó')
  return null
}

describe('FE-001: ErrorBoundary', () => {
  it('muestra un aviso en lugar de dejar la pantalla en blanco y permite reintentar', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    boom.fail = true
    const onReset = vi.fn(() => {
      boom.fail = false
    })
    render(
      <ErrorBoundary area="Prueba" onReset={onReset}>
        <Boom />
      </ErrorBoundary>
    )
    expect(screen.getByRole('alert').textContent).toContain('Algo salió mal en Prueba')
    expect(screen.getByText('explotó')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }))
    expect(onReset).toHaveBeenCalledOnce()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('Shell: un error en una pantalla no tumba el menú y cambiar de pantalla la recupera', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    installFakeApi({ 'cash.summary': () => null, 'cash.list': () => [] })
    const { Shell } = await import('@/app/Shell')
    render(
      <SessionProvider initial={SESSION}>
        <Shell />
      </SessionProvider>
    )
    // El POS es la pantalla inicial de quien vende y falla al renderizar.
    expect((await screen.findByRole('alert')).textContent).toContain('Algo salió mal en Punto de venta')
    fireEvent.click(screen.getByRole('button', { name: 'Caja' }))
    await screen.findByRole('heading', { name: 'Caja' })
    expect(screen.queryByText(/Algo salió mal en Punto de venta/)).toBeNull()
  })
})

describe('FE-005: CashPage.openDetail', () => {
  it('si falla la consulta del detalle, se informa al usuario y no queda una promesa rechazada', async () => {
    const error = vi.spyOn(toast, 'error')
    installFakeApi({
      'cash.summary': (input) => {
        if (input) throw new Error('disco ocupado')
        return null
      },
      'cash.list': () => [{ ...REGISTER, status: 'closed', closedAt: '2026-12-10T20:00:00.000Z', closedByName: 'Dueño' }]
    })
    render(
      <SessionProvider initial={SESSION}>
        <CashPage navigate={() => {}} />
      </SessionProvider>
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Ver' }))
    await waitFor(() => expect(error).toHaveBeenCalledOnce())
    expect(String(error.mock.calls[0]![0])).toContain('No se pudo abrir el detalle de la caja')
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('FE-006: la sesión aplica la zona horaria del negocio', () => {
  it('setSession con otra zona cambia el formato de las fechas', async () => {
    installFakeApi()
    let set: ((s: typeof SESSION | null) => void) | null = null
    function Probe() {
      const ctx = useSession()
      set = ctx.setSession
      return <span data-testid="when">{formatDateTime('2026-12-10T18:00:00.000Z')}</span>
    }
    render(
      <SessionProvider initial={SESSION}>
        <Probe />
      </SessionProvider>
    )
    expect(screen.getByTestId('when').textContent).toMatch(/\b12:00\b/)
    set!({ ...SESSION, timezone: 'America/Tijuana' })
    await waitFor(() => expect(screen.getByTestId('when').textContent).toMatch(/\b10:00\b/))
    expect(getDisplayTimeZone()).toBe('America/Tijuana')
  })
})

describe('FE-002: IdleWatcher conectado a la sesión', () => {
  it('con 1 minuto de límite avisa actividad a Main a los 20 s y tolera fallos de auth.session', async () => {
    vi.useFakeTimers()
    try {
      const { calls } = installFakeApi({
        'auth.session': () => {
          throw new Error('IPC caído')
        }
      })
      render(
        <SessionProvider initial={{ ...SESSION, idleTimeoutMinutes: 1 }}>
          <span>contenido</span>
        </SessionProvider>
      )
      fireEvent.mouseMove(window)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(calls.filter((c) => c.path === 'auth.ping')).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(40_000)
      expect(calls.filter((c) => c.path === 'auth.session').length).toBeGreaterThanOrEqual(3)
      expect(screen.getByText('contenido')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })
})

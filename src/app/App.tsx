import { useEffect, useState } from 'react'
import { Toaster } from 'sonner'
import type { SessionInfo } from '@shared/types'
import { api, call, errorMessage } from '@/lib/api'
import { setDisplayTimeZone } from '@/lib/utils'
import { ChangePasswordPage } from '@/pages/auth/ChangePasswordPage'
import { LoginPage } from '@/pages/auth/LoginPage'
import { SetupWizard } from '@/pages/auth/SetupWizard'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { Shell } from './Shell'
import { SessionProvider, useSession } from './session'

type Boot = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; setupRequired: boolean; session: SessionInfo | null }

export function App() {
  const [boot, setBoot] = useState<Boot>({ state: 'loading' })

  useEffect(() => {
    ;(async () => {
      try {
        const { required } = await call(api().setup.status())
        const session = required ? null : await call(api().auth.session())
        // FE-006: zona horaria del negocio antes del primer render con sesión.
        if (session) setDisplayTimeZone(session.timezone)
        setBoot({ state: 'ready', setupRequired: required, session })
      } catch (e) {
        setBoot({ state: 'error', message: errorMessage(e) })
      }
    })()
  }, [])

  return (
    <>
      <Toaster richColors position="top-right" closeButton />
      {boot.state === 'loading' && <div className="grid h-full place-items-center text-muted-foreground">Cargando…</div>}
      {boot.state === 'error' && <div className="grid h-full place-items-center text-destructive">{boot.message}</div>}
      {boot.state === 'ready' &&
        (boot.setupRequired ? (
          <SetupWizard onDone={() => setBoot({ state: 'ready', setupRequired: false, session: null })} />
        ) : (
          <SessionProvider initial={boot.session}>
            <Gate />
          </SessionProvider>
        ))}
    </>
  )
}

/** Decide la pantalla según la sesión que tiene el Main Process. */
function Gate() {
  const { session } = useSession()
  if (!session) return <LoginPage />
  if (session.mustChangePassword) return <ChangePasswordPage forced />
  return (
    <ErrorBoundary area="la aplicación">
      <Shell />
    </ErrorBoundary>
  )
}

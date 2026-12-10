import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import type { PermissionKey } from '@shared/permissions'
import type { SessionInfo } from '@shared/types'
import { api, call, onSessionLost } from '@/lib/api'
import { setDisplayTimeZone } from '@/lib/utils'
import { startIdleWatch } from './idle'

interface SessionContextValue {
  session: SessionInfo | null
  setSession: (s: SessionInfo | null) => void
  /** Solo comodidad visual: el Main Process vuelve a verificar cada permiso. */
  can: (permission: PermissionKey) => boolean
  logout: () => Promise<void>
}

const SessionContext = createContext<SessionContextValue | null>(null)

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext)
  if (!ctx) throw new Error('useSession fuera de SessionProvider')
  return ctx
}

export function SessionProvider({ initial, children }: { initial: SessionInfo | null; children: ReactNode }) {
  // FE-006: la zona del negocio se aplica cada vez que llega una sesión nueva (App la aplica a la
  // sesión inicial; aquí, a cada setSession), nunca como efecto del render.
  const [session, setSessionState] = useState<SessionInfo | null>(initial)
  const setSession = useCallback((next: SessionInfo | null) => {
    if (next) setDisplayTimeZone(next.timezone)
    setSessionState(next)
  }, [])

  useEffect(
    () =>
      onSessionLost((code, message) => {
        if (code === 'PASSWORD_CHANGE_REQUIRED') {
          setSessionState((s) => (s ? { ...s, mustChangePassword: true } : s))
          return
        }
        setSessionState((s) => {
          if (s) toast.warning(message)
          return null
        })
      }),
    []
  )

  const logout = useCallback(async () => {
    try {
      await call(api().auth.logout())
    } finally {
      setSession(null)
    }
  }, [setSession])

  const value = useMemo<SessionContextValue>(
    () => ({
      session,
      setSession,
      can: (p) => session?.permissions.includes(p) ?? false,
      logout
    }),
    [session, setSession, logout]
  )

  return (
    <SessionContext.Provider value={value}>
      {session && <IdleWatcher minutes={session.idleTimeoutMinutes} />}
      {children}
    </SessionContext.Provider>
  )
}

/** RF-001 / FE-002: conecta el vigilante de inactividad (src/app/idle.ts) con la sesión. */
function IdleWatcher({ minutes }: { minutes: number }) {
  const { setSession } = useSession()

  useEffect(
    () =>
      startIdleWatch({
        minutes,
        target: window,
        setInterval: (fn, ms) => window.setInterval(fn, ms),
        clearInterval: (id) => window.clearInterval(id),
        ping: () => api().auth.ping(),
        sessionEnded: async () => {
          const res = await api().auth.session()
          return res.ok && res.data === null
        },
        onExpired: () => {
          toast.warning('La sesión se cerró por inactividad')
          setSession(null)
        }
      }),
    [minutes, setSession]
  )

  return null
}

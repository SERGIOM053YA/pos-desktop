import { IPC } from '@shared/ipc'
import type { HandlerDef, IpcDeps } from './handler'

/** Asistente inicial y sesión. La identidad se fija aquí, en Main, al iniciar sesión. */
export function authHandlers({ services, session }: IpcDeps): HandlerDef[] {
  return [
    {
      channel: IPC.setup.status,
      access: 'public',
      run: () => ({ required: services.auth.isSetupRequired() })
    },
    {
      channel: IPC.setup.create,
      access: 'public',
      run: (_ctx, input) => services.auth.createInitialSuperadmin(input)
    },
    {
      channel: IPC.auth.login,
      access: 'public',
      run: async (_ctx, input) => {
        const info = await services.auth.login(input)
        session.start(info.userId)
        return info
      }
    },
    {
      channel: IPC.auth.recover,
      access: 'public',
      run: (_ctx, input) => services.auth.recoverSuperadmin(input)
    },
    {
      // Público para que la interfaz sepa si hay sesión; no revela nada sin ella.
      channel: IPC.auth.session,
      access: 'public',
      run: () => {
        if (session.isIdle()) {
          const expired = session.end()
          if (expired !== null) services.auth.logout(expired, 'idle')
          return null
        }
        const userId = session.peek()
        if (userId === null) return null
        try {
          return services.auth.sessionInfo(userId)
        } catch {
          session.end()
          return null
        }
      }
    },
    {
      channel: IPC.auth.ping,
      access: 'session-any',
      run: () => null
    },
    {
      channel: IPC.auth.logout,
      access: 'session-any',
      run: (ctx) => {
        session.end()
        services.auth.logout(ctx.userId!, 'manual')
        return null
      }
    },
    {
      channel: IPC.auth.changePassword,
      access: 'session-any',
      run: (ctx, input) => services.auth.changePassword(ctx.userId!, input)
    }
  ]
}

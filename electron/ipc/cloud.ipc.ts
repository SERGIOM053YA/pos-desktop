import { IPC } from '@shared/ipc'
import type { HandlerDef, IpcDeps } from './handler'

/** Bloque 4C: respaldo cifrado en la nube (WebDAV) y licencia. */
export function cloudHandlers({ services }: IpcDeps): HandlerDef[] {
  const { cloud, license } = services
  return [
    { channel: IPC.cloud.status, access: 'session', run: (c) => cloud.status(c.userId!) },
    { channel: IPC.cloud.configure, access: 'session', run: (c, i) => cloud.configure(c.userId!, i) },
    { channel: IPC.cloud.clear, access: 'session', run: (c) => cloud.clear(c.userId!) },
    { channel: IPC.cloud.test, access: 'session', run: (c) => cloud.test(c.userId!) },
    { channel: IPC.cloud.upload, access: 'session', run: (c, i) => cloud.upload(c.userId!, i) },
    { channel: IPC.cloud.listRemote, access: 'session', run: (c) => cloud.listRemote(c.userId!) },
    { channel: IPC.cloud.download, access: 'session', run: (c, i) => cloud.download(c.userId!, i) },
    // La licencia siempre se puede consultar y renovar, aun en modo solo lectura (license-policy.ts).
    {
      channel: IPC.license.status,
      access: 'session',
      run: (c) => {
        services.access.actor(c.userId!)
        return license.status()
      }
    },
    { channel: IPC.license.activate, access: 'session', run: (c, i) => license.activate(c.userId!, i) }
  ]
}

import { IPC } from '@shared/ipc'
import { userIdSchema } from '@shared/schemas'
import type { HandlerDef, IpcDeps } from './handler'

/** Usuarios, roles y permisos. */
export function userHandlers({ services }: IpcDeps): HandlerDef[] {
  const users = services.users
  return [
    { channel: IPC.users.list, access: 'session', run: (c) => users.list(c.userId!) },
    { channel: IPC.users.create, access: 'session', run: (c, i) => users.create(c.userId!, i) },
    { channel: IPC.users.update, access: 'session', run: (c, i) => users.update(c.userId!, i) },
    { channel: IPC.users.setActive, access: 'session', run: (c, i) => users.setActive(c.userId!, i) },
    { channel: IPC.users.resetPassword, access: 'session', run: (c, i) => users.resetPassword(c.userId!, i) },
    {
      channel: IPC.users.unlock,
      access: 'session',
      run: (c, i) => users.unlock(c.userId!, userIdSchema.parse(i).userId)
    },
    { channel: IPC.roles.list, access: 'session', run: (c) => users.listRoles(c.userId!) },
    { channel: IPC.roles.permissions, access: 'session', run: (c) => users.listPermissions(c.userId!) },
    { channel: IPC.roles.setPermissions, access: 'session', run: (c, i) => users.setRolePermissions(c.userId!, i) }
  ]
}

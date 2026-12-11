import { useState } from 'react'
import { Plus, Users } from 'lucide-react'
import type { RoleKey } from '@shared/permissions'
import type { UserDto } from '@shared/types'
import { useSession } from '@/app/session'
import type { PageProps } from '@/app/Shell'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Alert, Badge, Card, EmptyRow, Field, Input, LoadingState, PageHeader, Select, Table, TBody, Td, Th, THead, Tr } from '@/components/ui/primitives'
import { api, call } from '@/lib/api'
import { useAction, useLoad } from '@/lib/hooks'
import { formatDateTime } from '@/lib/utils'

const ROLE_OPTIONS: Array<{ key: RoleKey; label: string }> = [
  { key: 'seller', label: 'Vendedor' },
  { key: 'admin', label: 'Administrador' },
  { key: 'superadmin', label: 'Superadmin' }
]

export function UsersPage(_props: PageProps) {
  const { session, can } = useSession()
  const users = useLoad(() => call(api().users.list()), [])
  const [creating, setCreating] = useState(false)
  const [resetting, setResetting] = useState<UserDto | null>(null)
  const { run } = useAction()

  /** Solo comodidad: el Main Process aplica la misma jerarquía. */
  const canManage = (roleKey: RoleKey) =>
    roleKey === 'superadmin'
      ? session?.roleKey === 'superadmin'
      : roleKey === 'admin'
        ? can('users.manage_admins')
        : can('users.manage') || can('users.manage_admins')
  const assignable = ROLE_OPTIONS.filter((r) => canManage(r.key))

  const act = async (action: () => Promise<unknown>, success: string) => {
    if (await run(action, success)) void users.reload()
  }

  return (
    <div>
      <PageHeader
        title="Usuarios"
        description="Cada usuario entra con su propia contraseña. Los usuarios no se borran: se desactivan."
        actions={
          assignable.length > 0 && (
            <Button onClick={() => setCreating(true)}>
              <Plus /> Nuevo usuario
            </Button>
          )
        }
      />
      <Card>
        {users.error && (
          <div className="p-4">
            <Alert>{users.error}</Alert>
          </div>
        )}
        <Table>
          <THead>
            <Tr>
              <Th>Nombre</Th>
              <Th>Usuario</Th>
              <Th>Rol</Th>
              <Th>Último acceso</Th>
              <Th>Estado</Th>
              <Th />
            </Tr>
          </THead>
          <TBody>
            {users.loading && !users.data && !users.error && (
              <tr>
                <td colSpan={6}>
                  <LoadingState label="Cargando usuarios…" className="py-8" />
                </td>
              </tr>
            )}
            {users.data?.length === 0 && (
              <EmptyRow colSpan={6} icon={Users}>
                Aún no hay usuarios. Crea el primero con «Nuevo usuario».
              </EmptyRow>
            )}
            {users.data?.map((u) => {
              const locked = u.lockedUntil !== null && new Date(u.lockedUntil).getTime() > Date.now()
              const manageable = canManage(u.roleKey) && u.id !== session?.userId
              return (
                <Tr key={u.id}>
                  <Td className="font-medium">{u.fullName}</Td>
                  <Td className="font-mono text-xs">{u.username}</Td>
                  <Td>{u.roleName}</Td>
                  <Td>{formatDateTime(u.lastLoginAt)}</Td>
                  <Td className="space-x-1">
                    {u.isActive ? <Badge tone="success">Activo</Badge> : <Badge tone="muted">Inactivo</Badge>}
                    {locked && <Badge tone="danger">Bloqueado</Badge>}
                    {u.mustChangePassword && <Badge tone="warning">Cambio pendiente</Badge>}
                  </Td>
                  <Td className="text-right">
                    {manageable && (
                      <div className="flex justify-end gap-1">
                        {locked && (
                          <Button size="sm" variant="ghost" onClick={() => act(() => call(api().users.unlock({ userId: u.id })), 'Usuario desbloqueado')}>
                            Desbloquear
                          </Button>
                        )}
                        <Button size="sm" variant="ghost" onClick={() => setResetting(u)}>
                          Restablecer contraseña
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => act(() => call(api().users.setActive({ userId: u.id, active: !u.isActive })), u.isActive ? 'Usuario desactivado' : 'Usuario activado')}
                        >
                          {u.isActive ? 'Desactivar' : 'Activar'}
                        </Button>
                      </div>
                    )}
                  </Td>
                </Tr>
              )
            })}
          </TBody>
        </Table>
      </Card>

      {creating && (
        <CreateUserDialog
          roles={assignable}
          onClose={(changed) => {
            setCreating(false)
            if (changed) void users.reload()
          }}
        />
      )}
      {resetting && (
        <ResetPasswordDialog
          user={resetting}
          onClose={(changed) => {
            setResetting(null)
            if (changed) void users.reload()
          }}
        />
      )}
    </div>
  )
}

function CreateUserDialog({ roles, onClose }: { roles: Array<{ key: RoleKey; label: string }>; onClose: (changed: boolean) => void }) {
  const [form, setForm] = useState({ fullName: '', username: '', roleKey: roles[0]!.key, temporaryPassword: '' })
  const { busy, fields, message, run } = useAction()
  const submit = async () => {
    if (await run(() => call(api().users.create(form)), 'Usuario creado. Deberá cambiar su contraseña al entrar.')) onClose(true)
  }
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose(false)}
      title="Nuevo usuario"
      description="Entrégale la contraseña temporal; el sistema le pedirá cambiarla en su primer acceso."
      footer={
        <>
          <Button variant="outline" onClick={() => onClose(false)}>
            Cancelar
          </Button>
          <Button onClick={submit} disabled={busy}>
            Crear
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {message && <Alert>{message}</Alert>}
        <Field label="Nombre completo" error={fields.fullName}>
          <Input autoFocus value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} />
        </Field>
        <Field label="Usuario" error={fields.username}>
          <Input value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} autoComplete="off" />
        </Field>
        <Field label="Rol" error={fields.roleKey}>
          <Select value={form.roleKey} onChange={(e) => setForm({ ...form, roleKey: e.target.value as RoleKey })}>
            {roles.map((r) => (
              <option key={r.key} value={r.key}>
                {r.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Contraseña temporal" error={fields.temporaryPassword} hint="Mínimo 8 caracteres, con letra y número.">
          <Input type="password" value={form.temporaryPassword} onChange={(e) => setForm({ ...form, temporaryPassword: e.target.value })} autoComplete="new-password" />
        </Field>
      </div>
    </Dialog>
  )
}

function ResetPasswordDialog({ user, onClose }: { user: UserDto; onClose: (changed: boolean) => void }) {
  const [temporaryPassword, setPassword] = useState('')
  const { busy, fields, message, run } = useAction()
  const submit = async () => {
    if (await run(() => call(api().users.resetPassword({ userId: user.id, temporaryPassword })), 'Contraseña restablecida')) onClose(true)
  }
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose(false)}
      title={`Restablecer contraseña de ${user.fullName}`}
      description="También quita el bloqueo por intentos fallidos. Deberá cambiarla al entrar."
      footer={
        <>
          <Button variant="outline" onClick={() => onClose(false)}>
            Cancelar
          </Button>
          <Button onClick={submit} disabled={busy}>
            Restablecer
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {message && <Alert>{message}</Alert>}
        <Field label="Contraseña temporal" error={fields.temporaryPassword}>
          <Input autoFocus type="password" value={temporaryPassword} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
        </Field>
      </div>
    </Dialog>
  )
}

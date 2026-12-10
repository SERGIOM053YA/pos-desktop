import { useState, type ChangeEvent, type FormEvent } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Alert, Field, Input } from '@/components/ui/primitives'
import { useSession } from '@/app/session'
import { api, call } from '@/lib/api'
import { useAction } from '@/lib/hooks'
import { AuthLayout } from './AuthLayout'

/** Cambio de contraseña: obligatorio tras un restablecimiento, o voluntario desde el menú. */
export function ChangePasswordPage({ forced = false, onDone }: { forced?: boolean; onDone?: () => void }) {
  const { setSession, logout } = useSession()
  const [form, setForm] = useState({ currentPassword: '', newPassword: '', confirm: '' })
  const [confirmError, setConfirmError] = useState<string>()
  const { busy, fields, message, run } = useAction()

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (form.newPassword !== form.confirm) return setConfirmError('Las contraseñas no coinciden')
    setConfirmError(undefined)
    const session = await run(() => call(api().auth.changePassword({ currentPassword: form.currentPassword, newPassword: form.newPassword })))
    if (session) {
      toast.success('Contraseña actualizada')
      setSession(session)
      onDone?.()
    }
  }

  const set = (k: keyof typeof form) => (e: ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value })
  const body = (
    <form className="space-y-4" onSubmit={submit}>
      {message && <Alert>{message}</Alert>}
      <Field label={forced ? 'Contraseña temporal' : 'Contraseña actual'} error={fields.currentPassword}>
        <Input autoFocus type="password" value={form.currentPassword} onChange={set('currentPassword')} autoComplete="current-password" />
      </Field>
      <Field label="Nueva contraseña" error={fields.newPassword} hint="Mínimo 8 caracteres, con letra y número.">
        <Input type="password" value={form.newPassword} onChange={set('newPassword')} autoComplete="new-password" />
      </Field>
      <Field label="Confirmar nueva contraseña" error={confirmError}>
        <Input type="password" value={form.confirm} onChange={set('confirm')} autoComplete="new-password" />
      </Field>
      <div className="flex gap-2">
        {forced && (
          <Button variant="outline" onClick={() => void logout()}>
            Salir
          </Button>
        )}
        <Button type="submit" className="flex-1" disabled={busy}>
          Guardar contraseña
        </Button>
      </div>
    </form>
  )

  if (!forced) return body
  return (
    <AuthLayout title="Cambia tu contraseña" subtitle="Tu contraseña fue asignada por un administrador. Elige una nueva para continuar.">
      {body}
    </AuthLayout>
  )
}

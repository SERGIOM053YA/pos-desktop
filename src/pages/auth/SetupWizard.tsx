import { useState, type ChangeEvent, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Alert, Field, Input } from '@/components/ui/primitives'
import { api, call } from '@/lib/api'
import { useAction } from '@/lib/hooks'
import { AuthLayout, RecoveryCodeNotice } from './AuthLayout'

/** RF-001: asistente que crea el primer Superadmin. La base inicia sin datos de negocio. */
export function SetupWizard({ onDone }: { onDone: () => void }) {
  const [form, setForm] = useState({ fullName: '', username: '', password: '', confirm: '' })
  const [code, setCode] = useState<string | null>(null)
  const [confirmError, setConfirmError] = useState<string>()
  const { busy, fields, message, run } = useAction()

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (form.password !== form.confirm) {
      setConfirmError('Las contraseñas no coinciden')
      return
    }
    setConfirmError(undefined)
    const result = await run(() => call(api().setup.create({ fullName: form.fullName, username: form.username, password: form.password })))
    if (result) setCode(result.recoveryCode)
  }

  if (code) {
    return (
      <AuthLayout title="Guarda tu código de recuperación">
        <RecoveryCodeNotice code={code} onConfirm={onDone} />
      </AuthLayout>
    )
  }

  const set = (k: keyof typeof form) => (e: ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value })
  return (
    <AuthLayout title="Configuración inicial" subtitle="Crea la cuenta del Superadmin, dueño del sistema. Podrás crear más usuarios después.">
      <form className="space-y-4" onSubmit={submit}>
        {message && <Alert>{message}</Alert>}
        <Field label="Nombre completo" error={fields.fullName}>
          <Input autoFocus value={form.fullName} onChange={set('fullName')} />
        </Field>
        <Field label="Usuario" error={fields.username} hint="Letras, números, punto o guion. Sin espacios.">
          <Input value={form.username} onChange={set('username')} autoComplete="off" />
        </Field>
        <Field label="Contraseña" error={fields.password} hint="Mínimo 8 caracteres, con al menos una letra y un número.">
          <Input type="password" value={form.password} onChange={set('password')} autoComplete="new-password" />
        </Field>
        <Field label="Confirmar contraseña" error={confirmError}>
          <Input type="password" value={form.confirm} onChange={set('confirm')} autoComplete="new-password" />
        </Field>
        <Button type="submit" size="lg" className="w-full" disabled={busy}>
          {busy ? 'Creando…' : 'Crear Superadmin'}
        </Button>
      </form>
    </AuthLayout>
  )
}

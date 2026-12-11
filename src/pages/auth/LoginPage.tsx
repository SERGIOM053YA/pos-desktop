import { useState, type ChangeEvent, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Alert, Field, Input } from '@/components/ui/primitives'
import { useSession } from '@/app/session'
import { api, call } from '@/lib/api'
import { useAction } from '@/lib/hooks'
import { AuthLayout, RecoveryCodeNotice } from './AuthLayout'

export function LoginPage() {
  const [mode, setMode] = useState<'login' | 'recover'>('login')
  return mode === 'login' ? <LoginForm onRecover={() => setMode('recover')} /> : <RecoverForm onBack={() => setMode('login')} />
}

function LoginForm({ onRecover }: { onRecover: () => void }) {
  const { setSession } = useSession()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const { busy, message, run } = useAction()

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const session = await run(() => call(api().auth.login({ username, password })))
    if (session) setSession(session)
    else setPassword('')
  }

  return (
    <AuthLayout title="Iniciar sesión">
      <form className="space-y-4" onSubmit={submit}>
        {message && <Alert>{message}</Alert>}
        <Field label="Usuario">
          <Input autoFocus value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" className="h-10" />
        </Field>
        <Field label="Contraseña">
          <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" className="h-10" />
        </Field>
        <Button type="submit" size="lg" className="w-full" disabled={busy || !username || !password}>
          {busy ? 'Verificando…' : 'Entrar'}
        </Button>
        <p className="text-center text-xs text-muted-foreground">
          ¿Olvidaste tu contraseña? Pide a un administrador que la restablezca.
          <br />
          <button type="button" className="mt-1 text-primary hover:underline" onClick={onRecover}>
            Soy Superadmin y tengo mi código de recuperación
          </button>
        </p>
      </form>
    </AuthLayout>
  )
}

function RecoverForm({ onBack }: { onBack: () => void }) {
  const [form, setForm] = useState({ username: '', recoveryCode: '', newPassword: '', confirm: '' })
  const [newCode, setNewCode] = useState<string | null>(null)
  const [confirmError, setConfirmError] = useState<string>()
  const { busy, fields, message, run } = useAction()

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (form.newPassword !== form.confirm) return setConfirmError('Las contraseñas no coinciden')
    setConfirmError(undefined)
    const result = await run(() =>
      call(api().auth.recover({ username: form.username, recoveryCode: form.recoveryCode, newPassword: form.newPassword }))
    )
    if (result) setNewCode(result.recoveryCode)
  }

  if (newCode) {
    return (
      <AuthLayout title="Contraseña restablecida" subtitle="Tu código anterior ya no sirve. Este es el nuevo.">
        <RecoveryCodeNotice code={newCode} onConfirm={onBack} />
      </AuthLayout>
    )
  }

  const set = (k: keyof typeof form) => (e: ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value })
  return (
    <AuthLayout title="Recuperar Superadmin" subtitle="Usa el código impreso que guardaste al configurar el sistema.">
      <form className="space-y-4" onSubmit={submit}>
        {message && <Alert>{message}</Alert>}
        <Field label="Usuario Superadmin">
          <Input autoFocus value={form.username} onChange={set('username')} />
        </Field>
        <Field label="Código de recuperación" error={fields.recoveryCode}>
          <Input value={form.recoveryCode} onChange={set('recoveryCode')} placeholder="XXXXX-XXXXX-XXXXX-XXXXX" className="font-mono uppercase" />
        </Field>
        <Field label="Nueva contraseña" error={fields.newPassword} hint="Mínimo 8 caracteres, con letra y número.">
          <Input type="password" value={form.newPassword} onChange={set('newPassword')} autoComplete="new-password" />
        </Field>
        <Field label="Confirmar contraseña" error={confirmError}>
          <Input type="password" value={form.confirm} onChange={set('confirm')} autoComplete="new-password" />
        </Field>
        <div className="flex gap-2">
          <Button variant="outline" onClick={onBack}>
            Volver
          </Button>
          <Button type="submit" className="flex-1" disabled={busy}>
            Restablecer
          </Button>
        </div>
      </form>
    </AuthLayout>
  )
}

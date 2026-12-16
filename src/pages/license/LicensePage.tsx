import { useRef, useState } from 'react'
import { BadgeCheck, Copy, KeyRound } from 'lucide-react'
import type { LicenseStatus } from '@shared/types'
import type { PageProps } from '@/app/Shell'
import { useLicenseStatus } from '@/app/license-status'
import { useSession } from '@/app/session'
import { Button } from '@/components/ui/button'
import { Alert, Badge, Card, CardHeader, Field, Input, LoadingState, PageHeader, Textarea } from '@/components/ui/primitives'
import { api, call } from '@/lib/api'
import { useAction, useLoad } from '@/lib/hooks'
import { copyText, LICENSE_STATE_LABEL, LICENSE_TYPE_LABEL } from '@/lib/license'
import { formatDateTime } from '@/lib/utils'

const stateTone = (s: LicenseStatus) => (s.state === 'active' ? (s.warning ? 'warning' : 'success') : s.state === 'grace' ? 'warning' : 'danger')

/**
 * Bloque 4C: plan, estado, huella del equipo y activación offline de una licencia firmada (Ed25519).
 * Disponible aun en modo solo lectura. Activar exige el permiso settings.manage (lo valida Main).
 */
export function LicensePage(_props: PageProps) {
  const license = useLicenseStatus()
  const status = useLoad(() => call(api().license.status()), [])
  const { can } = useSession()
  const [token, setToken] = useState('')
  const [copied, setCopied] = useState<boolean | null>(null)
  const { busy, message, run } = useAction()
  const machineInput = useRef<HTMLInputElement>(null)

  const activate = async () => {
    const next = await run(() => call(api().license.activate({ token: token.trim() })), 'Licencia activada')
    if (next) {
      status.setData(next)
      setToken('')
      license.refresh()
    }
  }

  const copy = async (machineId: string) => setCopied(await copyText(machineId, machineInput.current))

  const s = status.data
  return (
    <div className="max-w-3xl space-y-4">
      <PageHeader title="Licencia" description="La licencia se verifica sin Internet con una firma digital. Para renovar, envía la huella de este equipo al dueño y pega aquí la clave que te devuelva." />
      {status.error && <Alert>{status.error}</Alert>}
      {!s && !status.error && <LoadingState label="Consultando licencia…" />}
      {s && (
        <>
          <Card>
            <CardHeader title="Estado" actions={<Badge tone={stateTone(s)} data-testid="license-state">{LICENSE_STATE_LABEL[s.state]}</Badge>} />
            <div className="space-y-3 p-5 text-sm">
              {s.state !== 'active' && <Alert tone={s.state === 'grace' ? 'warning' : 'danger'}>{s.message}</Alert>}
              <dl className="grid grid-cols-[11rem_1fr] gap-x-4 gap-y-1.5">
                <dt className="text-muted-foreground">Plan</dt>
                <dd className="font-medium" data-testid="license-plan">{LICENSE_TYPE_LABEL[s.type]}</dd>
                <dt className="text-muted-foreground">Días restantes</dt>
                <dd data-testid="license-days">{s.daysLeft === null ? 'Sin vencimiento' : s.daysLeft}</dd>
                <dt className="text-muted-foreground">Vence</dt>
                <dd>{s.expiresAt ? formatDateTime(s.expiresAt) : 'Nunca'}</dd>
                {s.graceEndsAt && (
                  <>
                    <dt className="text-muted-foreground">Fin del periodo de gracia</dt>
                    <dd>{formatDateTime(s.graceEndsAt)}</dd>
                  </>
                )}
                {s.customer && (
                  <>
                    <dt className="text-muted-foreground">Cliente</dt>
                    <dd>{s.customer}</dd>
                  </>
                )}
              </dl>
            </div>
          </Card>
          <Card>
            <CardHeader title="Huella de este equipo" description="Cópiala y envíala al dueño para que emita la licencia de este equipo." />
            <div className="flex items-end gap-2 p-5">
              <Field label="Huella (machineId)" className="flex-1">
                <Input ref={machineInput} value={s.machineId} readOnly className="font-mono tracking-wider" aria-label="Huella del equipo" onFocus={(e) => e.currentTarget.select()} />
              </Field>
              <Button variant="outline" onClick={() => void copy(s.machineId)}>
                <Copy /> Copiar
              </Button>
            </div>
            {copied !== null && (
              <p className="px-5 pb-4 text-sm text-muted-foreground" role="status">
                {copied ? 'Huella copiada al portapapeles.' : 'No se pudo copiar: selecciónala y usa Ctrl+C.'}
              </p>
            )}
          </Card>
          <Card>
            <CardHeader title="Activar licencia" description="Pega la clave completa (empieza con POS1.). Funciona sin Internet." />
            <div className="space-y-3 p-5">
              {message && <Alert>{message}</Alert>}
              {!can('settings.manage') && <Alert tone="info">Solo un usuario con permiso de Configuración puede activar licencias.</Alert>}
              <Field label="Clave de licencia">
                <Textarea value={token} onChange={(e) => setToken(e.target.value)} rows={4} className="font-mono text-xs" spellCheck={false} aria-label="Clave de licencia" />
              </Field>
              <div className="flex justify-end">
                <Button onClick={() => void activate()} disabled={busy || token.trim().length < 20 || !can('settings.manage')}>
                  {busy ? <KeyRound /> : <BadgeCheck />} {busy ? 'Verificando…' : 'Activar'}
                </Button>
              </div>
            </div>
          </Card>
        </>
      )}
    </div>
  )
}

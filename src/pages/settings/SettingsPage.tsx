import { useEffect, useState } from 'react'
import { widthForPaper, type AppSettings } from '@shared/settings'
import type { TicketPaperSize } from '@shared/types'
import type { PageProps } from '@/app/Shell'
import { useSession } from '@/app/session'
import { Button } from '@/components/ui/button'
import { Alert, Badge, Card, CardHeader, Field, Input, LoadingState, PageHeader, Select } from '@/components/ui/primitives'
import { api, call } from '@/lib/api'
import { useAction, useLoad } from '@/lib/hooks'
import { LICENSE_STATE_LABEL, LICENSE_TYPE_LABEL } from '@/lib/license'

const parsePaper = (value: string): TicketPaperSize => (value === '58mm' || value === 'letter' ? value : '80mm')

/** RF-016: datos del negocio, ticket, caducidades y seguridad de acceso. */
export function SettingsPage({ navigate }: PageProps) {
  const settings = useLoad(() => call(api().settings.get()), [])
  const license = useLoad(() => call(api().license.status()), [])
  const printers = useLoad(() => call(api().tickets.printers()), [])
  const [draft, setDraft] = useState<AppSettings | null>(null)
  const { busy, fields, message, run } = useAction()
  const { setSession } = useSession()

  useEffect(() => {
    if (settings.data) setDraft(settings.data)
  }, [settings.data])

  if (!draft) {
    return (
      <div className="max-w-3xl">
        <PageHeader title="Configuración" description="Datos del negocio, ticket, caducidades y seguridad de acceso." />
        {settings.error ? <Alert>{settings.error}</Alert> : <LoadingState label="Cargando configuración…" />}
      </div>
    )
  }

  const business = draft['business.info']
  const setBusiness = (k: keyof typeof business, v: string) => setDraft({ ...draft, 'business.info': { ...business, [k]: v } })
  const setInt = (k: keyof AppSettings, v: string) => setDraft({ ...draft, [k]: /^\d+$/.test(v) ? Number.parseInt(v, 10) : (v as never) })

  const save = async () => {
    const saved = await run(() => call(api().settings.update(draft)), 'Configuración guardada')
    if (saved) {
      setDraft(saved)
      // FE-006: la zona horaria y la inactividad viajan en la sesión; se refresca para aplicarlas ya.
      const fresh = await call(api().auth.session()).catch(() => null)
      if (fresh) setSession(fresh)
    }
  }

  const err = (k: string) => fields[k]
  return (
    <div className="max-w-3xl space-y-4">
      <PageHeader title="Configuración" description="Los cambios quedan registrados en la auditoría." actions={<Button onClick={save} disabled={busy}>Guardar cambios</Button>} />
      {message && <Alert>{message}</Alert>}
      {license.data && (
        <Card data-testid="settings-license">
          <CardHeader
            title="Licencia"
            description={license.data.message}
            actions={
              <Button variant="outline" onClick={() => navigate('license')}>
                Ver o activar licencia
              </Button>
            }
          />
          <div className="flex flex-wrap items-center gap-3 px-5 py-3 text-sm">
            <span className="font-medium">{LICENSE_TYPE_LABEL[license.data.type]}</span>
            <Badge tone={license.data.writable ? (license.data.warning ? 'warning' : 'success') : 'danger'}>{LICENSE_STATE_LABEL[license.data.state]}</Badge>
            <span className="text-muted-foreground">{license.data.daysLeft === null ? 'Sin vencimiento' : `${license.data.daysLeft} día(s) restantes`}</span>
            <span className="font-mono text-xs text-muted-foreground">Equipo {license.data.machineId}</span>
          </div>
        </Card>
      )}
      <Card>
        <CardHeader title="Datos del negocio" description="Aparecen en el ticket. El ticket no es comprobante fiscal; los precios incluyen IVA." />
        <div className="grid grid-cols-2 gap-4 p-5">
          <Field label="Nombre comercial" className="col-span-2">
            <Input value={business.name} onChange={(e) => setBusiness('name', e.target.value)} />
          </Field>
          <Field label="Dirección" className="col-span-2">
            <Input value={business.address} onChange={(e) => setBusiness('address', e.target.value)} />
          </Field>
          <Field label="Teléfono">
            <Input value={business.phone} onChange={(e) => setBusiness('phone', e.target.value)} />
          </Field>
          <Field label="RFC (opcional)">
            <Input value={business.taxId} onChange={(e) => setBusiness('taxId', e.target.value.toUpperCase())} />
          </Field>
          <Field label="Pie del ticket" className="col-span-2">
            <Input value={business.ticketFooter} onChange={(e) => setBusiness('ticketFooter', e.target.value)} />
          </Field>
          <Field label="Tamaño de papel del ticket">
            <Select
              value={draft['ticket.paper_size']}
              onChange={(e) => {
                const paper = parsePaper(e.target.value)
                setDraft({ ...draft, 'ticket.paper_size': paper, 'ticket.width_mm': widthForPaper(paper) })
              }}
            >
              <option value="58mm">58 mm</option>
              <option value="80mm">80 mm</option>
              <option value="letter">Carta</option>
            </Select>
          </Field>
          <Field label="Impresora de tickets" hint="Sin impresora elegida se muestra el diálogo de impresión de Windows.">
            <Select value={draft['ticket.printer_name'] ?? ''} onChange={(e) => setDraft({ ...draft, 'ticket.printer_name': e.target.value || null })}>
              <option value="">Preguntar al imprimir</option>
              {draft['ticket.printer_name'] && !printers.data?.some((p) => p.name === draft['ticket.printer_name']) && (
                <option value={draft['ticket.printer_name']}>{draft['ticket.printer_name']} (no conectada)</option>
              )}
              {printers.data?.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.displayName}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      </Card>
      <Card>
        <CardHeader title="Inventario" />
        <div className="grid grid-cols-2 gap-4 p-5">
          <Field label="Días de alerta antes de la caducidad" error={err('inventory.expiry_alert_days')}>
            <Input value={String(draft['inventory.expiry_alert_days'])} onChange={(e) => setInt('inventory.expiry_alert_days', e.target.value)} inputMode="numeric" />
          </Field>
        </div>
      </Card>
      <Card>
        <CardHeader title="Acceso" />
        <div className="grid grid-cols-3 gap-4 p-5">
          <Field label="Intentos fallidos antes de bloquear" error={err('auth.max_failed_attempts')}>
            <Input value={String(draft['auth.max_failed_attempts'])} onChange={(e) => setInt('auth.max_failed_attempts', e.target.value)} inputMode="numeric" />
          </Field>
          <Field label="Minutos de bloqueo" error={err('auth.lock_minutes')}>
            <Input value={String(draft['auth.lock_minutes'])} onChange={(e) => setInt('auth.lock_minutes', e.target.value)} inputMode="numeric" />
          </Field>
          <Field label="Cierre por inactividad (min)" error={err('auth.idle_timeout_minutes')}>
            <Input value={String(draft['auth.idle_timeout_minutes'])} onChange={(e) => setInt('auth.idle_timeout_minutes', e.target.value)} inputMode="numeric" />
          </Field>
        </div>
      </Card>
      <Card>
        <CardHeader title="Descuentos por rol" description="Porcentaje máximo de descuento sin autorización de un administrador." />
        <div className="grid grid-cols-3 gap-4 p-5">
          {(['seller', 'admin', 'superadmin'] as const).map((role) => (
            <Field key={role} label={role === 'seller' ? 'Vendedor (%)' : role === 'admin' ? 'Administrador (%)' : 'Superadmin (%)'}>
              <Input
                value={String(draft['sales.discount_limit_bp'][role] / 100)}
                inputMode="numeric"
                onChange={(e) => {
                  if (!/^\d{0,3}$/.test(e.target.value)) return
                  const pct = Math.min(100, Number.parseInt(e.target.value || '0', 10))
                  setDraft({ ...draft, 'sales.discount_limit_bp': { ...draft['sales.discount_limit_bp'], [role]: pct * 100 } })
                }}
              />
            </Field>
          ))}
        </div>
      </Card>
      <Card>
        <CardHeader title="Respaldos" description="Copia verificada al cerrar la aplicación y bajo demanda (menú Respaldos). Usa una ruta completa; de preferencia otra unidad o una USB." />
        <div className="grid grid-cols-2 gap-4 p-5">
          <Field label="Carpeta" hint="Vacío: Documentos\POS Desktop\Respaldos">
            <Input value={draft['backups.directory'] ?? ''} onChange={(e) => setDraft({ ...draft, 'backups.directory': e.target.value.trim() ? e.target.value : null })} />
          </Field>
          <Field label="Respaldos a conservar" error={err('backups.retention')}>
            <Input value={String(draft['backups.retention'])} onChange={(e) => setInt('backups.retention', e.target.value)} inputMode="numeric" />
          </Field>
        </div>
      </Card>
    </div>
  )
}

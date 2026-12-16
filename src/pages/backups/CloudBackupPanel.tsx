import { useEffect, useState } from 'react'
import { CloudDownload, CloudUpload, PlugZap, Trash2 } from 'lucide-react'
import { CLOUD_PASSPHRASE_MIN } from '@shared/schemas'
import type { CloudBackupStatus, CloudRemoteFile } from '@shared/types'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { Button } from '@/components/ui/button'
import { Alert, Badge, Card, CardHeader, Field, Input } from '@/components/ui/primitives'
import { api, call, errorMessage } from '@/lib/api'
import { useLoad } from '@/lib/hooks'
import { formatDateTime } from '@/lib/utils'

interface Draft {
  url: string
  username: string
  password: string
  passphrase: string
  autoUpload: boolean
  remoteRetention: string
  allowPrivateNetwork: boolean
}

const draftFrom = (s: CloudBackupStatus): Draft => ({
  url: s.url ?? '',
  username: s.username ?? '',
  password: '',
  passphrase: '',
  autoUpload: s.autoUpload,
  remoteRetention: String(s.remoteRetention),
  allowPrivateNetwork: s.allowPrivateNetwork
})

/**
 * Bloque 4C: respaldo cifrado en la nube (Nextcloud / ownCloud por WebDAV). Las credenciales viajan una vez
 * a Main, que las cifra con el almacén seguro de Windows; nunca regresan a la interfaz (solo «guardada»).
 */
export function CloudBackupPanel({
  canConfigure,
  canUpload,
  onUploaded,
  onDownloaded
}: {
  canConfigure: boolean
  canUpload: boolean
  onUploaded: () => void
  /** Archivo descifrado y aprobado: la página abre la verificación/restauración. */
  onDownloaded: (filePath: string) => void
}) {
  const status = useLoad(() => call(api().cloud.status()), [])
  const [draft, setDraft] = useState<Draft | null>(null)
  const [busy, setBusy] = useState<null | 'save' | 'test' | 'upload' | 'list' | 'download' | 'clear'>(null)
  const [message, setMessage] = useState<{ tone: 'success' | 'danger' | 'info'; text: string } | null>(null)
  const [fields, setFields] = useState<Record<string, string>>({})
  const [remote, setRemote] = useState<CloudRemoteFile[] | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)

  useEffect(() => {
    if (status.data) setDraft(draftFrom(status.data))
  }, [status.data])

  const act = async <T,>(kind: NonNullable<typeof busy>, action: () => Promise<T>, success: (r: T) => string | null): Promise<T | undefined> => {
    setBusy(kind)
    setMessage(null)
    setFields({})
    try {
      const result = await action()
      const text = success(result)
      if (text) setMessage({ tone: 'success', text })
      return result
    } catch (e) {
      setMessage({ tone: 'danger', text: errorMessage(e) })
      const f = (e as { fields?: Record<string, string> }).fields
      if (f) setFields(f)
      return undefined
    } finally {
      setBusy(null)
    }
  }

  if (status.error) return <Alert>{status.error}</Alert>
  const s = status.data
  if (!s || !draft) return null

  const save = async () => {
    const retention = /^\d{1,3}$/.test(draft.remoteRetention) ? Number(draft.remoteRetention) : -1
    const next = await act(
      'save',
      () =>
        call(
          api().cloud.configure({
            url: draft.url,
            username: draft.username,
            password: draft.password || undefined,
            passphrase: draft.passphrase || undefined,
            autoUpload: draft.autoUpload,
            remoteRetention: retention,
            allowPrivateNetwork: draft.allowPrivateNetwork
          })
        ),
      () => 'Configuración de la nube guardada (cifrada en este equipo)'
    )
    if (next) {
      status.setData(next)
      // Los secretos no se conservan en la interfaz después de enviarlos.
      setDraft(draftFrom(next))
    }
  }

  const disabled = busy !== null
  return (
    <Card data-testid="cloud-panel">
      <CardHeader
        title="Respaldo en la nube (WebDAV)"
        description="Nextcloud u ownCloud. Cada respaldo se comprime y se cifra en este equipo (AES-256-GCM) antes de subirse: el servidor nunca ve tus datos."
        actions={
          <Badge tone={s.configured ? (s.lastUpload && !s.lastUpload.ok ? 'danger' : 'success') : 'muted'} data-testid="cloud-state">
            {s.configured ? (s.uploading ? 'Subiendo…' : s.lastUpload && !s.lastUpload.ok ? 'Con error' : 'Configurado') : 'Sin configurar'}
          </Badge>
        }
      />
      <div className="space-y-4 p-5 text-sm">
        {!s.secureStorageAvailable && <Alert tone="warning">Este equipo no ofrece almacén seguro de credenciales: la nube no se puede configurar.</Alert>}
        {message && <Alert tone={message.tone}>{message.text}</Alert>}
        {s.lastUpload && (
          <p className="text-muted-foreground">
            Última subida: {formatDateTime(s.lastUpload.at)} · {s.lastUpload.message}
          </p>
        )}
        {canConfigure && (
          <>
            <div className="grid grid-cols-2 gap-4">
              <Field label="URL WebDAV (https://…)" error={fields.url} className="col-span-2" hint="Nextcloud: https://tu-servidor/remote.php/dav/files/USUARIO/">
                <Input value={draft.url} onChange={(e) => setDraft({ ...draft, url: e.target.value })} placeholder="https://nube.ejemplo.mx/remote.php/dav/files/tienda/" aria-label="URL WebDAV" />
              </Field>
              <Field label="Usuario" error={fields.username}>
                <Input value={draft.username} onChange={(e) => setDraft({ ...draft, username: e.target.value })} autoComplete="off" aria-label="Usuario WebDAV" />
              </Field>
              <Field label="Contraseña de aplicación" error={fields.password} hint={s.hasPassword ? 'Guardada. Déjala vacía para conservarla.' : undefined}>
                <Input type="password" value={draft.password} onChange={(e) => setDraft({ ...draft, password: e.target.value })} autoComplete="new-password" aria-label="Contraseña de aplicación" />
              </Field>
              <Field
                label="Frase de cifrado de los respaldos"
                error={fields.passphrase}
                className="col-span-2"
                hint={
                  s.hasPassphrase
                    ? 'Guardada. Déjala vacía para conservarla. Si la cambias, los respaldos anteriores solo se abren con la frase anterior.'
                    : `Mínimo ${CLOUD_PASSPHRASE_MIN} caracteres. Anótala en un lugar seguro: sin ella no se pueden abrir los respaldos.`
                }
              >
                <Input type="password" value={draft.passphrase} onChange={(e) => setDraft({ ...draft, passphrase: e.target.value })} autoComplete="new-password" aria-label="Frase de cifrado" />
              </Field>
              <Field label="Respaldos a conservar en la nube" error={fields.remoteRetention} hint="0 = no borrar ninguno. La cuota típica es de 5 GB.">
                <Input value={draft.remoteRetention} onChange={(e) => setDraft({ ...draft, remoteRetention: e.target.value })} inputMode="numeric" aria-label="Respaldos a conservar en la nube" />
              </Field>
              <div className="space-y-2 pt-6">
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={draft.autoUpload} onChange={(e) => setDraft({ ...draft, autoUpload: e.target.checked })} aria-label="Subida automática" />
                  Subir automáticamente (tras respaldar, al cerrar caja y al salir)
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={draft.allowPrivateNetwork} onChange={(e) => setDraft({ ...draft, allowPrivateNetwork: e.target.checked })} aria-label="Servidor en mi red local" />
                  Servidor en mi red local (IP privada)
                </label>
              </div>
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              {s.configured && (
                <Button
                  variant="ghost"
                  disabled={disabled}
                  onClick={() => setConfirmClear(true)}
                >
                  <Trash2 /> Quitar
                </Button>
              )}
              <Button variant="outline" disabled={disabled || !s.configured} onClick={() => void act('test', () => call(api().cloud.test()), (r) => r.message)}>
                <PlugZap /> {busy === 'test' ? 'Probando…' : 'Probar conexión'}
              </Button>
              <Button disabled={disabled || !s.secureStorageAvailable} onClick={() => void save()}>
                {busy === 'save' ? 'Guardando…' : 'Guardar'}
              </Button>
            </div>
          </>
        )}
        {s.configured && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-4">
            <span className="text-muted-foreground">Subida automática: {s.autoUpload ? 'activada' : 'desactivada'}</span>
            <div className="flex gap-2">
              {canConfigure && (
                <Button
                  variant="outline"
                  disabled={disabled}
                  onClick={() => void act('list', () => call(api().cloud.listRemote()), (r) => (r.length === 0 ? 'No hay respaldos en la nube todavía' : null)).then((r) => r && setRemote(r))}
                >
                  <CloudDownload /> Ver respaldos en la nube
                </Button>
              )}
              {canUpload && (
                <Button
                  disabled={disabled}
                  onClick={() =>
                    void act('upload', () => call(api().cloud.upload()), (r) => `Respaldo subido y cifrado: ${r.backup.fileName}`).then((r) => {
                      if (r) onUploaded()
                      void status.reload()
                    })
                  }
                >
                  <CloudUpload /> {busy === 'upload' ? 'Subiendo…' : 'Subir respaldo ahora'}
                </Button>
              )}
            </div>
          </div>
        )}
        {remote && remote.length > 0 && (
          <ul className="divide-y rounded-md border" aria-label="Respaldos en la nube">
            {remote.map((f) => (
              <li key={f.name} className="flex items-center justify-between gap-3 px-3 py-2">
                <span className="min-w-0 truncate font-mono text-xs">{f.name}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={disabled}
                  onClick={() =>
                    void act('download', () => call(api().cloud.download({ name: f.name })), () => null).then((r) => r && onDownloaded(r.filePath))
                  }
                >
                  <CloudDownload /> Descargar y verificar
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {/* UX-4C-001: quitar la configuración borra la contraseña de cifrado guardada; se confirma antes. */}
      <ConfirmDialog
        open={confirmClear}
        title="¿Quitar la configuración de la nube?"
        description="Se borrarán de este equipo la dirección, el usuario y las contraseñas guardadas. Los respaldos que ya están en la nube no se eliminan, pero para descargarlos tendrás que volver a capturar la frase de cifrado."
        confirmLabel="Quitar configuración"
        onCancel={() => setConfirmClear(false)}
        onConfirm={() => {
          setConfirmClear(false)
          void act('clear', () => call(api().cloud.clear()), () => 'Configuración de la nube eliminada de este equipo').then((n) => n && status.setData(n))
        }}
      />
    </Card>
  )
}

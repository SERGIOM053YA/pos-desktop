import { useState } from 'react'
import { DatabaseBackup, FolderOpen, RotateCcw, ShieldCheck } from 'lucide-react'
import { RESTORE_CONFIRMATION, type BackupSourceInput } from '@shared/schemas'
import type { BackupDto, BackupInspection, BackupTrigger } from '@shared/types'
import type { PageProps } from '@/app/Shell'
import { useSession } from '@/app/session'
import { CloudBackupPanel } from './CloudBackupPanel'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Alert, Badge, Card, CardHeader, EmptyRow, Field, Input, PageHeader, Table, TBody, Td, Th, THead, Tr } from '@/components/ui/primitives'
import { api, call, errorMessage } from '@/lib/api'
import { useLoad } from '@/lib/hooks'
import { formatDateTime } from '@/lib/utils'

const TRIGGER: Record<BackupTrigger, string> = {
  manual: 'Manual',
  on_exit: 'Al cerrar',
  pre_restore: 'Antes de restaurar',
  cash_close: 'Al cerrar caja'
}

/** Bloque 4C: dónde está cada respaldo (indicador del historial). */
export function cloudBadge(b: BackupDto): { tone: 'muted' | 'success' | 'danger' | 'info'; label: string; title?: string } {
  if (b.cloudStatus === 'uploaded') return { tone: 'success', label: 'En la nube', title: b.cloudUploadedAt ? `Subido ${formatDateTime(b.cloudUploadedAt)}` : undefined }
  if (b.cloudStatus === 'error') return { tone: 'danger', label: 'Error', title: b.cloudError ?? undefined }
  if (b.cloudStatus === 'pending') return { tone: 'info', label: 'Subiendo…' }
  return { tone: 'muted', label: 'Local' }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** RF-014: respaldos manuales, historial, verificación y restauración (solo Superadmin). */
export function BackupsPage(_props: PageProps) {
  const { can } = useSession()
  const status = useLoad(() => call(api().backups.status()), [])
  const list = useLoad(() => call(api().backups.list()), [])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null)
  const [inspection, setInspection] = useState<{ source: BackupSourceInput; data: BackupInspection; restore: boolean } | null>(null)
  const canRestore = can('backups.restore')

  const reload = async () => {
    await Promise.all([status.reload(), list.reload()])
  }

  const createNow = async () => {
    setBusy(true)
    setMessage(null)
    try {
      const b = await call(api().backups.create())
      setMessage({ tone: 'success', text: `Respaldo creado: ${b.fileName} (${formatBytes(b.sizeBytes)}), integridad verificada.` })
      await reload()
    } catch (e) {
      setMessage({ tone: 'danger', text: errorMessage(e) })
    } finally {
      setBusy(false)
    }
  }

  const inspect = async (source: BackupSourceInput, restore: boolean) => {
    setBusy(true)
    setMessage(null)
    try {
      setInspection({ source, data: await call(api().backups.inspect(source)), restore })
    } catch (e) {
      setMessage({ tone: 'danger', text: errorMessage(e) })
    } finally {
      setBusy(false)
    }
  }

  const pickFile = async () => {
    try {
      const path = await call(api().backups.pickFile())
      if (path) await inspect({ filePath: path }, true)
    } catch (e) {
      setMessage({ tone: 'danger', text: errorMessage(e) })
    }
  }

  return (
    <div className="max-w-5xl space-y-4">
      <PageHeader
        title="Respaldos"
        description="Copias verificadas de la base de datos. Se hace una automáticamente al cerrar la aplicación."
        actions={
          <div className="flex gap-2">
            {canRestore && (
              <Button variant="outline" onClick={() => void pickFile()} disabled={busy}>
                <FolderOpen /> Restaurar desde archivo…
              </Button>
            )}
            {can('backups.create') && (
              <Button onClick={() => void createNow()} disabled={busy}>
                <DatabaseBackup /> {busy ? 'Respaldando…' : 'Respaldar ahora'}
              </Button>
            )}
          </div>
        }
      />
      {message && <Alert tone={message.tone}>{message.text}</Alert>}
      {status.error && <Alert>{status.error}</Alert>}
      {status.data && (
        <Card>
          <CardHeader
            title="Configuración"
            description="La carpeta y la cantidad a conservar se cambian en Configuración. Conviene una carpeta en otra unidad o en una USB."
          />
          <div className="grid grid-cols-3 gap-4 p-5 text-sm">
            <div>
              <div className="text-muted-foreground">Carpeta</div>
              <div className="break-all font-medium">{status.data.directory}</div>
            </div>
            <div>
              <div className="text-muted-foreground">Se conservan</div>
              <div className="font-medium">Últimos {status.data.retention}</div>
            </div>
            <div>
              <div className="text-muted-foreground">Último respaldo</div>
              <div className="font-medium">{status.data.lastBackup ? formatDateTime(status.data.lastBackup.createdAt) : 'Ninguno'}</div>
            </div>
          </div>
        </Card>
      )}
      {(can('backups.create') || canRestore) && (
        <CloudBackupPanel
          canConfigure={canRestore}
          canUpload={can('backups.create')}
          onUploaded={() => void reload()}
          onDownloaded={(filePath) => void inspect({ filePath }, true)}
        />
      )}
      <Card>
        <Table>
          <THead>
            <Tr>
              <Th>Fecha</Th>
              <Th>Tipo</Th>
              <Th>Ubicación</Th>
              <Th>Archivo</Th>
              <Th className="text-right">Tamaño</Th>
              <Th>Hizo</Th>
              <Th />
            </Tr>
          </THead>
          <TBody>
            {list.data?.length === 0 && (
              <EmptyRow colSpan={7} icon={DatabaseBackup}>
                Aún no hay respaldos. Usa «Respaldar ahora» para crear el primero.
              </EmptyRow>
            )}
            {list.data?.map((b: BackupDto) => (
              <Tr key={b.id}>
                <Td>{formatDateTime(b.createdAt)}</Td>
                <Td>
                  <Badge tone={b.trigger === 'pre_restore' ? 'warning' : 'muted'}>{TRIGGER[b.trigger]}</Badge>
                </Td>
                <Td>
                  {(() => {
                    const c = cloudBadge(b)
                    return (
                      <Badge tone={c.tone} title={c.title} data-testid="cloud-badge">
                        {c.label}
                      </Badge>
                    )
                  })()}
                </Td>
                <Td className="text-xs">
                  {b.fileName}
                  {!b.exists && <span className="block text-muted-foreground">Eliminado por la retención</span>}
                </Td>
                <Td className="text-right tabular-nums">{formatBytes(b.sizeBytes)}</Td>
                <Td>{b.userName ?? 'Sistema'}</Td>
                <Td className="whitespace-nowrap text-right">
                  {b.exists && (
                    <>
                      <Button size="sm" variant="ghost" onClick={() => void inspect({ backupId: b.id }, false)} disabled={busy}>
                        <ShieldCheck /> Verificar
                      </Button>
                      {canRestore && (
                        <Button size="sm" variant="ghost" onClick={() => void inspect({ backupId: b.id }, true)} disabled={busy}>
                          <RotateCcw /> Restaurar
                        </Button>
                      )}
                    </>
                  )}
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      </Card>
      {inspection && (
        <InspectionDialog
          source={inspection.source}
          data={inspection.data}
          restore={inspection.restore && canRestore}
          onClose={() => setInspection(null)}
        />
      )}
    </div>
  )
}

/** Resultado de la verificación y, si aplica, confirmación de la restauración. */
export function InspectionDialog({
  source,
  data,
  restore,
  onClose
}: {
  source: BackupSourceInput
  data: BackupInspection
  restore: boolean
  onClose: () => void
}) {
  const [confirmation, setConfirmation] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  const confirmed = confirmation.trim().toUpperCase() === RESTORE_CONFIRMATION

  const run = async () => {
    setBusy(true)
    setError(null)
    try {
      await call(api().backups.restore({ ...source, confirmation }))
      setDone(true)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && !done && onClose()}
      title={restore ? 'Restaurar respaldo' : 'Verificación del respaldo'}
      description={data.fileName}
      className="max-w-xl"
      footer={
        done ? undefined : (
          <>
            <Button variant="outline" onClick={onClose} disabled={busy}>
              {restore ? 'Cancelar' : 'Cerrar'}
            </Button>
            {restore && (
              <Button variant="destructive" onClick={() => void run()} disabled={!data.restorable || !confirmed || busy}>
                {busy ? 'Restaurando…' : 'Restaurar y reiniciar'}
              </Button>
            )}
          </>
        )
      }
    >
      {done ? (
        <Alert tone="success">Respaldo restaurado. La aplicación se está reiniciando…</Alert>
      ) : (
        <div className="space-y-3 text-sm">
          {error && <Alert>{error}</Alert>}
          {data.problems.length > 0 ? (
            <Alert>
              {data.problems.map((p) => (
                <span key={p} className="block">
                  {p}
                </span>
              ))}
            </Alert>
          ) : (
            <Alert tone="success">Integridad correcta{data.hashMatches ? ' y SHA-256 igual al registrado' : ''}.</Alert>
          )}
          <dl className="grid grid-cols-[10rem_1fr] gap-x-4 gap-y-1">
            <dt className="text-muted-foreground">Ventas registradas</dt>
            <dd>{data.salesCount ?? '—'}</dd>
            <dt className="text-muted-foreground">Última venta</dt>
            <dd>{formatDateTime(data.lastSaleAt)}</dd>
            <dt className="text-muted-foreground">Tamaño</dt>
            <dd>{formatBytes(data.sizeBytes)}</dd>
            <dt className="text-muted-foreground">SHA-256</dt>
            <dd className="break-all font-mono text-xs">{data.sha256}</dd>
          </dl>
          {restore && data.restorable && (
            <>
              <Alert tone="warning">
                Todo lo registrado después de este respaldo se perderá de la base activa. Antes se guarda un respaldo del estado actual, y
                después la aplicación se reinicia.
              </Alert>
              <Field label={`Escribe ${RESTORE_CONFIRMATION} para confirmar`}>
                <Input value={confirmation} onChange={(e) => setConfirmation(e.target.value)} autoComplete="off" />
              </Field>
            </>
          )}
        </div>
      )}
    </Dialog>
  )
}

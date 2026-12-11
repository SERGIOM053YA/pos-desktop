import { useState } from 'react'
import { ChevronLeft, ChevronRight, Download, Eye, FileSearch, Search } from 'lucide-react'
import { toCsv } from '@shared/csv'
import type { AuditQueryInput } from '@shared/schemas'
import type { AuditEntryDto } from '@shared/types'
import type { PageProps } from '@/app/Shell'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Alert, Badge, Card, EmptyRow, Field, Input, PageHeader, Select, Table, TBody, Td, Th, THead, Tr } from '@/components/ui/primitives'
import { api, call, errorMessage } from '@/lib/api'
import { useLoad } from '@/lib/hooks'
import { formatDateTime } from '@/lib/utils'

export const AUDIT_PAGE_SIZE = 50
/** Tope de filas al exportar: el máximo que acepta una consulta. */
const EXPORT_LIMIT = 1000

interface Filters {
  from: string
  to: string
  userId: string
  module: string
  action: string
}

const EMPTY: Filters = { from: '', to: '', userId: '', module: '', action: '' }

export function toQuery(f: Filters): AuditQueryInput {
  return {
    from: f.from || null,
    to: f.to || null,
    userId: f.userId ? Number(f.userId) : null,
    module: f.module || null,
    action: f.action || null
  }
}

const json = (v: unknown) => (v === null || v === undefined ? '' : JSON.stringify(v))

export function auditCsv(items: AuditEntryDto[]): string {
  return toCsv(
    ['Fecha (UTC)', 'Usuario', 'Autorizó', 'Módulo', 'Acción', 'Entidad', 'Registro', 'Motivo', 'Antes', 'Después'],
    items.map((i) => [i.createdAt, i.userName ?? 'Sistema', i.authorizedByName, i.module, i.action, i.entity, i.entityId, i.reason, json(i.oldData), json(i.newData)])
  )
}

/** RF-013 / CA-017: consulta de la bitácora de auditoría (solo lectura). */
export function AuditPage(_props: PageProps) {
  const [draft, setDraft] = useState<Filters>(EMPTY)
  const [filters, setFilters] = useState<Filters>(EMPTY)
  const [offset, setOffset] = useState(0)
  const [detail, setDetail] = useState<AuditEntryDto | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const options = useLoad(() => call(api().audit.filters()), [])
  const page = useLoad(() => call(api().audit.list({ ...toQuery(filters), limit: AUDIT_PAGE_SIZE, offset })), [filters, offset])

  const set = (key: keyof Filters) => (e: { target: { value: string } }) => setDraft((d) => ({ ...d, [key]: e.target.value }))

  const exportCsv = async () => {
    setError(null)
    setNotice(null)
    try {
      const data = await call(api().audit.list({ ...toQuery(filters), limit: EXPORT_LIMIT, offset: 0 }))
      const path = await call(api().reports.saveCsv({ suggestedName: 'auditoria.csv', content: auditCsv(data.items), report: 'audit' }))
      if (path) {
        setNotice(
          data.total > data.items.length
            ? `Se exportaron los ${data.items.length} registros más recientes de ${data.total}; acota las fechas para el resto. Guardado en ${path}`
            : `Bitácora guardada en ${path}`
        )
      }
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  const total = page.data?.total ?? 0
  const last = Math.min(offset + AUDIT_PAGE_SIZE, total)

  return (
    <div className="max-w-6xl space-y-4">
      <PageHeader
        title="Auditoría"
        description="Quién hizo qué y cuándo. La bitácora no se puede modificar."
        actions={
          <Button variant="outline" onClick={() => void exportCsv()} disabled={total === 0}>
            <Download /> Exportar CSV
          </Button>
        }
      />
      <Card>
        <form
          className="flex flex-wrap items-end gap-3 p-4"
          onSubmit={(e) => {
            e.preventDefault()
            setOffset(0)
            setFilters(draft)
          }}
        >
          <Field label="Desde" className="w-40">
            <Input type="date" value={draft.from} onChange={set('from')} />
          </Field>
          <Field label="Hasta" className="w-40">
            <Input type="date" value={draft.to} onChange={set('to')} />
          </Field>
          <Field label="Usuario" className="w-48">
            <Select value={draft.userId} onChange={set('userId')}>
              <option value="">Todos</option>
              {options.data?.users.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Módulo" className="w-40">
            <Select value={draft.module} onChange={set('module')}>
              <option value="">Todos</option>
              {options.data?.modules.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Acción contiene" className="w-48">
            <Input value={draft.action} onChange={set('action')} placeholder="p. ej. cancel" maxLength={60} />
          </Field>
          <Button type="submit">
            <Search /> Buscar
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setDraft(EMPTY)
              setOffset(0)
              setFilters(EMPTY)
            }}
          >
            Limpiar
          </Button>
        </form>
      </Card>
      {(error ?? page.error) && <Alert>{error ?? page.error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      <Card>
        <Table>
          <THead>
            <Tr>
              <Th>Fecha</Th>
              <Th>Usuario</Th>
              <Th>Módulo</Th>
              <Th>Acción</Th>
              <Th>Registro</Th>
              <Th>Motivo</Th>
              <Th />
            </Tr>
          </THead>
          <TBody>
            {page.data?.items.length === 0 && (
              <EmptyRow colSpan={7} icon={FileSearch}>
                No hay registros con esos filtros.
              </EmptyRow>
            )}
            {page.data?.items.map((i) => (
              <Tr key={i.id}>
                <Td className="whitespace-nowrap">{formatDateTime(i.createdAt)}</Td>
                <Td>
                  {i.userName ?? 'Sistema'}
                  {i.authorizedByName && <span className="block text-xs text-muted-foreground">Autorizó: {i.authorizedByName}</span>}
                </Td>
                <Td>
                  <Badge tone="muted">{i.module}</Badge>
                </Td>
                <Td className="font-mono text-xs">{i.action}</Td>
                <Td className="text-xs">
                  {i.entity}
                  {i.entityId !== null && ` #${i.entityId}`}
                </Td>
                <Td className="max-w-xs truncate text-xs">{i.reason ?? ''}</Td>
                <Td className="text-right">
                  <Button size="sm" variant="ghost" onClick={() => setDetail(i)} aria-label={`Ver detalle ${i.id}`}>
                    <Eye />
                  </Button>
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
        <div className="flex items-center justify-between border-t px-4 py-2 text-sm text-muted-foreground">
          <span>{total === 0 ? 'Sin registros' : `${offset + 1}–${last} de ${total}`}</span>
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - AUDIT_PAGE_SIZE))} aria-label="Anterior">
              <ChevronLeft />
            </Button>
            <Button size="sm" variant="ghost" disabled={last >= total} onClick={() => setOffset(offset + AUDIT_PAGE_SIZE)} aria-label="Siguiente">
              <ChevronRight />
            </Button>
          </div>
        </div>
      </Card>
      {detail && (
        <Dialog open onOpenChange={(o) => !o && setDetail(null)} title={detail.action} description={formatDateTime(detail.createdAt)} className="max-w-3xl">
          <div className="space-y-3 text-sm">
            <dl className="grid grid-cols-[8rem_1fr] gap-x-4 gap-y-1">
              <dt className="text-muted-foreground">Usuario</dt>
              <dd>{detail.userName ?? 'Sistema'}</dd>
              {detail.authorizedByName && (
                <>
                  <dt className="text-muted-foreground">Autorizó</dt>
                  <dd>{detail.authorizedByName}</dd>
                </>
              )}
              <dt className="text-muted-foreground">Registro</dt>
              <dd>
                {detail.entity}
                {detail.entityId !== null && ` #${detail.entityId}`}
              </dd>
              {detail.reason && (
                <>
                  <dt className="text-muted-foreground">Motivo</dt>
                  <dd>{detail.reason}</dd>
                </>
              )}
            </dl>
            <div className="grid gap-3 md:grid-cols-2">
              <JsonBlock title="Antes" value={detail.oldData} />
              <JsonBlock title="Después" value={detail.newData} />
            </div>
          </div>
        </Dialog>
      )}
    </div>
  )
}

function JsonBlock({ title, value }: { title: string; value: unknown }) {
  return (
    <div>
      <div className="mb-1 text-xs font-medium text-muted-foreground">{title}</div>
      <pre className="max-h-80 overflow-auto rounded-md bg-muted p-3 text-xs">{value === null || value === undefined ? '—' : JSON.stringify(value, null, 2)}</pre>
    </div>
  )
}

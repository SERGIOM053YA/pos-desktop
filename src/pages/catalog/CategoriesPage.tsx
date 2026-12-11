import { useState, type FormEvent } from 'react'
import type { PageProps } from '@/app/Shell'
import { Button } from '@/components/ui/button'
import { FolderTree } from 'lucide-react'
import { Alert, Badge, Card, EmptyRow, Input, PageHeader, Table, TBody, Td, Th, THead, Tr } from '@/components/ui/primitives'
import { api, call } from '@/lib/api'
import { useAction, useLoad } from '@/lib/hooks'

export function CategoriesPage(_props: PageProps) {
  const categories = useLoad(() => call(api().catalog.categories({ includeInactive: true })), [])
  const [name, setName] = useState('')
  const [editing, setEditing] = useState<{ id: number; name: string } | null>(null)
  const { busy, fields, message, run } = useAction()

  const create = async (e: FormEvent) => {
    e.preventDefault()
    if (await run(() => call(api().catalog.createCategory({ name })), 'Categoría creada')) {
      setName('')
      void categories.reload()
    }
  }

  const rename = async () => {
    if (!editing) return
    if (await run(() => call(api().catalog.updateCategory({ categoryId: editing.id, name: editing.name })), 'Categoría actualizada')) {
      setEditing(null)
      void categories.reload()
    }
  }

  const toggle = async (id: number, active: boolean) => {
    if (await run(() => call(api().catalog.updateCategory({ categoryId: id, active })))) void categories.reload()
  }

  return (
    <div className="max-w-3xl">
      <PageHeader title="Categorías" description="Agrupan productos para buscarlos y filtrarlos. Se desactivan, no se borran." />
      <Card className="mb-4 p-4">
        <form onSubmit={create} className="flex gap-2">
          <Input aria-label="Nombre de la nueva categoría" placeholder="Nueva categoría, p. ej. Lácteos" value={name} onChange={(e) => setName(e.target.value)} aria-invalid={Boolean(fields.name)} />
          <Button type="submit" disabled={busy || name.trim().length < 2}>
            Agregar
          </Button>
        </form>
        {message && (
          <div className="mt-3">
            <Alert>{message}</Alert>
          </div>
        )}
      </Card>
      <Card>
        <Table>
          <THead>
            <Tr>
              <Th>Nombre</Th>
              <Th>Estado</Th>
              <Th />
            </Tr>
          </THead>
          <TBody>
            {categories.data?.length === 0 && (
              <EmptyRow colSpan={3} icon={FolderTree}>
                Aún no hay categorías. Agrega la primera arriba.
              </EmptyRow>
            )}
            {categories.data?.map((c) => (
              <Tr key={c.id}>
                <Td>
                  {editing?.id === c.id ? (
                    <div className="flex gap-2">
                      <Input autoFocus value={editing.name} onChange={(e) => setEditing({ id: c.id, name: e.target.value })} />
                      <Button size="sm" onClick={rename} disabled={busy}>
                        Guardar
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                        Cancelar
                      </Button>
                    </div>
                  ) : (
                    c.name
                  )}
                </Td>
                <Td>{c.isActive ? <Badge tone="success">Activa</Badge> : <Badge tone="muted">Inactiva</Badge>}</Td>
                <Td className="text-right">
                  {editing?.id !== c.id && (
                    <div className="flex justify-end gap-1">
                      <Button size="sm" variant="ghost" onClick={() => setEditing({ id: c.id, name: c.name })}>
                        Renombrar
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => toggle(c.id, !c.isActive)}>
                        {c.isActive ? 'Desactivar' : 'Activar'}
                      </Button>
                    </div>
                  )}
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      </Card>
    </div>
  )
}

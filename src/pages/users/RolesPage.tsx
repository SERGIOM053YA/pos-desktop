import { useEffect, useMemo, useState } from 'react'
import { MODULE_LABELS, type PermissionKey, type RoleKey } from '@shared/permissions'
import type { PageProps } from '@/app/Shell'
import { Button } from '@/components/ui/button'
import { ShieldCheck } from 'lucide-react'
import { Alert, Badge, Card, CardHeader, EmptyState, LoadingState, PageHeader } from '@/components/ui/primitives'
import { api, call } from '@/lib/api'
import { useAction, useLoad } from '@/lib/hooks'
import { cn } from '@/lib/utils'

/** RF-002: el Superadmin ajusta los permisos de Administrador y Vendedor. */
export function RolesPage(_props: PageProps) {
  const roles = useLoad(() => call(api().roles.list()), [])
  const permissions = useLoad(() => call(api().roles.permissions()), [])
  const [selected, setSelected] = useState<RoleKey>('seller')
  const [draft, setDraft] = useState<Set<PermissionKey>>(new Set())
  const { busy, message, run } = useAction()
  const role = roles.data?.find((r) => r.key === selected)

  useEffect(() => {
    if (role) setDraft(new Set(role.permissions))
  }, [role])

  const grouped = useMemo(() => {
    const groups = new Map<string, NonNullable<typeof permissions.data>>()
    for (const p of permissions.data ?? []) groups.set(p.module, [...(groups.get(p.module) ?? []), p])
    return [...groups.entries()]
  }, [permissions.data])

  const dirty = role ? role.permissions.length !== draft.size || role.permissions.some((p) => !draft.has(p)) : false

  const save = async () => {
    if (await run(() => call(api().roles.setPermissions({ roleKey: selected, permissionKeys: [...draft] })), 'Permisos actualizados')) {
      void roles.reload()
    }
  }

  return (
    <div className="max-w-4xl">
      <PageHeader title="Roles y permisos" description="Los cambios aplican de inmediato, incluso a usuarios con sesión abierta." />
      {(roles.error || permissions.error) && (
        <div className="mb-4">
          <Alert>{roles.error ?? permissions.error}</Alert>
        </div>
      )}
      {(roles.loading || permissions.loading) && !roles.data && !roles.error && <LoadingState label="Cargando roles…" />}
      {roles.data?.length === 0 && (
        <Card>
          <EmptyState icon={ShieldCheck} title="No hay roles configurados." />
        </Card>
      )}
      <div className="mb-4 flex gap-2" role="group" aria-label="Rol a editar">
        {roles.data?.map((r) => (
          <Button key={r.key} aria-pressed={r.key === selected} variant={r.key === selected ? 'default' : 'outline'} onClick={() => setSelected(r.key)}>
            {r.name}
          </Button>
        ))}
      </div>
      {message && (
        <div className="mb-4">
          <Alert>{message}</Alert>
        </div>
      )}
      {role && (
        <Card>
          <CardHeader
            title={role.name}
            description={role.editable ? 'Marca los permisos que tendrá este rol.' : 'Los permisos del Superadmin no se pueden modificar.'}
            actions={
              role.editable && (
                <>
                  <Button variant="outline" disabled={!dirty} onClick={() => setDraft(new Set(role.permissions))}>
                    Descartar
                  </Button>
                  <Button disabled={!dirty || busy} onClick={save}>
                    Guardar
                  </Button>
                </>
              )
            }
          />
          <div className="grid gap-5 p-5 md:grid-cols-2">
            {grouped.map(([module, perms]) => (
              <div key={module}>
                <div className="mb-2 text-sm font-semibold">{MODULE_LABELS[module] ?? module}</div>
                <div className="space-y-1.5">
                  {perms.map((p) => {
                    const locked = !role.editable || p.superadminOnly
                    return (
                      <label key={p.key} className={cn('flex items-start gap-2 text-sm', locked && 'opacity-60')}>
                        <input
                          type="checkbox"
                          className="mt-0.5 size-4"
                          disabled={locked}
                          checked={draft.has(p.key)}
                          onChange={(e) => {
                            const next = new Set(draft)
                            if (e.target.checked) next.add(p.key)
                            else next.delete(p.key)
                            setDraft(next)
                          }}
                        />
                        <span>
                          {p.description} <span className="font-mono text-xs text-muted-foreground">{p.key}</span>
                          {p.superadminOnly && (
                            <Badge tone="muted" className="ml-1">
                              Solo Superadmin
                            </Badge>
                          )}
                        </span>
                      </label>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}
    </div>
  )
}

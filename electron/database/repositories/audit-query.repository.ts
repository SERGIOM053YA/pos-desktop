import type { Sqlite } from '../connection'

export interface AuditFilter {
  fromIso: string | null
  toIso: string | null
  userId: number | null
  module: string | null
  action: string | null
  entity: string | null
  entityId: number | null
}

export interface AuditRawRow {
  id: number
  createdAt: string
  userId: number | null
  userName: string | null
  authorizedByName: string | null
  action: string
  module: string
  entity: string
  entityId: number | null
  oldData: string | null
  newData: string | null
  reason: string | null
}

/** Consulta de la auditoría con filtros (RF-013). Solo lectura: la tabla es de solo inserción. */
export class AuditQueryRepository {
  constructor(private readonly sqlite: Sqlite) {}

  private where(f: AuditFilter): { sql: string; params: Record<string, string | number> } {
    const parts: string[] = []
    const params: Record<string, string | number> = {}
    if (f.fromIso !== null) {
      parts.push('a.created_at >= @from')
      params.from = f.fromIso
    }
    if (f.toIso !== null) {
      parts.push('a.created_at < @to')
      params.to = f.toIso
    }
    if (f.userId !== null) {
      parts.push('(a.user_id = @userId OR a.authorized_by = @userId)')
      params.userId = f.userId
    }
    if (f.module !== null) {
      parts.push('a.module = @module')
      params.module = f.module
    }
    if (f.action !== null) {
      // LIKE con comodines escapados: «sale_» no debe coincidir con cualquier carácter.
      parts.push(`a.action LIKE @action ESCAPE '\\'`)
      params.action = `%${f.action.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
    }
    if (f.entity !== null) {
      parts.push('a.entity = @entity')
      params.entity = f.entity
    }
    if (f.entityId !== null) {
      parts.push('a.entity_id = @entityId')
      params.entityId = f.entityId
    }
    return { sql: parts.length ? `WHERE ${parts.join(' AND ')}` : '', params }
  }

  list(filter: AuditFilter, limit: number, offset: number): AuditRawRow[] {
    const { sql, params } = this.where(filter)
    return this.sqlite
      .prepare(
        `SELECT a.id, a.created_at AS createdAt, a.user_id AS userId, u.full_name AS userName,
                au.full_name AS authorizedByName, a.action, a.module, a.entity, a.entity_id AS entityId,
                a.old_data AS oldData, a.new_data AS newData, a.reason
         FROM audit_logs a
         LEFT JOIN users u ON u.id = a.user_id
         LEFT JOIN users au ON au.id = a.authorized_by
         ${sql}
         ORDER BY a.id DESC LIMIT @limit OFFSET @offset`
      )
      .all({ ...params, limit, offset }) as AuditRawRow[]
  }

  count(filter: AuditFilter): number {
    const { sql, params } = this.where(filter)
    return (this.sqlite.prepare(`SELECT count(*) AS n FROM audit_logs a ${sql}`).get(params) as { n: number }).n
  }

  modules(): string[] {
    return (this.sqlite.prepare('SELECT DISTINCT module FROM audit_logs ORDER BY module').all() as Array<{ module: string }>).map(
      (r) => r.module
    )
  }

  users(): Array<{ id: number; name: string }> {
    return this.sqlite.prepare('SELECT id, full_name AS name FROM users ORDER BY full_name').all() as Array<{ id: number; name: string }>
  }
}

import { categoryCreateSchema, categoryUpdateSchema } from '@shared/schemas'
import type { CategoryDto, UnitDto } from '@shared/types'
import type { AccessService } from './access.service'
import type { AuditService } from './audit.service'
import type { ServiceContext } from './context'
import { AppError, notFound } from './errors'

/** Categorías y unidades de medida. */
export class CatalogService {
  constructor(
    private readonly ctx: ServiceContext,
    private readonly access: AccessService,
    private readonly audit: AuditService
  ) {}

  /** Compara sin mayúsculas también en acentos (COLLATE NOCASE de SQLite solo cubre ASCII). */
  private nameTaken(name: string, exceptId?: number): boolean {
    const wanted = name.toLocaleLowerCase('es-MX')
    return this.ctx.repos.catalog
      .listCategories(true)
      .some((c) => c.id !== exceptId && c.name.toLocaleLowerCase('es-MX') === wanted)
  }

  listUnits(actorId: number): UnitDto[] {
    this.access.require(actorId, 'products.view')
    return this.ctx.repos.catalog.listUnits()
  }

  listCategories(actorId: number, includeInactive = false): CategoryDto[] {
    this.access.require(actorId, 'products.view')
    return this.ctx.repos.catalog.listCategories(includeInactive)
  }

  createCategory(actorId: number, input: unknown): CategoryDto {
    const data = categoryCreateSchema.parse(input)
    const actor = this.access.require(actorId, 'categories.manage')
    return this.ctx.handle.transaction(() => {
      if (this.nameTaken(data.name)) {
        throw new AppError('CONFLICT', 'Ya existe una categoría con ese nombre', { name: 'En uso' })
      }
      const category = this.ctx.repos.catalog.insertCategory(data.name)
      this.audit.log({
        userId: actor.userId,
        action: 'category.created',
        module: 'products',
        entity: 'categories',
        entityId: category.id,
        newData: category
      })
      return category
    })
  }

  updateCategory(actorId: number, input: unknown): CategoryDto {
    const data = categoryUpdateSchema.parse(input)
    const actor = this.access.require(actorId, 'categories.manage')
    return this.ctx.handle.transaction(() => {
      const category = this.ctx.repos.catalog.findCategory(data.categoryId)
      if (!category) throw notFound('La categoría')
      if (data.name && this.nameTaken(data.name, category.id)) {
        throw new AppError('CONFLICT', 'Ya existe una categoría con ese nombre', { name: 'En uso' })
      }
      const patch: { name?: string; isActive?: boolean } = {}
      if (data.name !== undefined) patch.name = data.name
      if (data.active !== undefined) patch.isActive = data.active
      if (Object.keys(patch).length === 0) return category
      this.ctx.repos.catalog.updateCategory(category.id, patch)
      const updated = this.ctx.repos.catalog.findCategory(category.id)!
      this.audit.log({
        userId: actor.userId,
        action: 'category.updated',
        module: 'products',
        entity: 'categories',
        entityId: category.id,
        oldData: category,
        newData: updated
      })
      return updated
    })
  }
}

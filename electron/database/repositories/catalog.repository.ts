import { asc, eq } from 'drizzle-orm'
import type { Db } from '../connection'
import { categories, units } from '../schema'

export type CategoryRow = typeof categories.$inferSelect
export type UnitRow = typeof units.$inferSelect

/** Categorías y unidades de medida. */
export class CatalogRepository {
  constructor(private readonly db: Db) {}

  listUnits(): UnitRow[] {
    return this.db.select().from(units).orderBy(asc(units.id)).all()
  }

  findUnit(id: number): UnitRow | undefined {
    return this.db.select().from(units).where(eq(units.id, id)).get()
  }

  listCategories(includeInactive: boolean): CategoryRow[] {
    const q = this.db.select().from(categories)
    return (includeInactive ? q : q.where(eq(categories.isActive, true))).orderBy(asc(categories.name)).all()
  }

  findCategory(id: number): CategoryRow | undefined {
    return this.db.select().from(categories).where(eq(categories.id, id)).get()
  }

  /** name es COLLATE NOCASE. */
  findCategoryByName(name: string): CategoryRow | undefined {
    return this.db.select().from(categories).where(eq(categories.name, name)).get()
  }

  insertCategory(name: string): CategoryRow {
    return this.db.insert(categories).values({ name }).returning().get()
  }

  updateCategory(id: number, patch: Partial<Pick<CategoryRow, 'name' | 'isActive'>>): void {
    this.db.update(categories).set(patch).where(eq(categories.id, id)).run()
  }
}

import { z } from 'zod'
import { IPC } from '@shared/ipc'
import type { HandlerDef, IpcDeps } from './handler'

const categoriesQuery = z.object({ includeInactive: z.boolean().default(false) }).nullish()

/** Unidades, categorías, productos y códigos de barras. */
export function catalogHandlers({ services }: IpcDeps): HandlerDef[] {
  const { catalog, products } = services
  return [
    { channel: IPC.catalog.units, access: 'session', run: (c) => catalog.listUnits(c.userId!) },
    {
      channel: IPC.catalog.categories,
      access: 'session',
      run: (c, i) => catalog.listCategories(c.userId!, categoriesQuery.parse(i)?.includeInactive ?? false)
    },
    { channel: IPC.catalog.createCategory, access: 'session', run: (c, i) => catalog.createCategory(c.userId!, i) },
    { channel: IPC.catalog.updateCategory, access: 'session', run: (c, i) => catalog.updateCategory(c.userId!, i) },
    { channel: IPC.products.search, access: 'session', run: (c, i) => products.search(c.userId!, i) },
    { channel: IPC.products.get, access: 'session', run: (c, i) => products.get(c.userId!, i) },
    { channel: IPC.products.findByCode, access: 'session', run: (c, i) => products.findByCode(c.userId!, i) },
    { channel: IPC.products.create, access: 'session', run: (c, i) => products.create(c.userId!, i) },
    { channel: IPC.products.update, access: 'session', run: (c, i) => products.update(c.userId!, i) },
    { channel: IPC.products.setActive, access: 'session', run: (c, i) => products.setActive(c.userId!, i) },
    { channel: IPC.products.addBarcode, access: 'session', run: (c, i) => products.addBarcode(c.userId!, i) },
    { channel: IPC.products.generateBarcode, access: 'session', run: (c, i) => products.generateInternalBarcode(c.userId!, i) },
    { channel: IPC.products.removeBarcode, access: 'session', run: (c, i) => products.removeBarcode(c.userId!, i) },
    { channel: IPC.products.setPrimaryBarcode, access: 'session', run: (c, i) => products.setPrimaryBarcode(c.userId!, i) }
  ]
}

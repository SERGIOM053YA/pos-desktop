import { win32 } from 'node:path'
import { z } from 'zod'
import { IPC } from '@shared/ipc'
import { AppError } from '../services/errors'
import type { HandlerDef, IpcDeps } from './handler'

/** Nombre del archivo con separadores de Windows o POSIX (el diálogo devuelve rutas de Windows). */
const basename = (path: string) => win32.basename(path)

const categoriesQuery = z.object({ includeInactive: z.boolean().default(false) }).nullish()

/** Unidades, categorías, productos, códigos de barras, imágenes y exportación del catálogo. */
export function catalogHandlers({ services, system }: IpcDeps): HandlerDef[] {
  const { catalog, products, productExport } = services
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
    { channel: IPC.products.setPrimaryBarcode, access: 'session', run: (c, i) => products.setPrimaryBarcode(c.userId!, i) },
    // Bloque 4A · imágenes: la ruta del archivo la elige el diálogo nativo de Main; el Renderer nunca envía rutas.
    {
      channel: IPC.products.pickImage,
      access: 'session',
      run: async (c, i) => {
        const productId = products.authorizeImagePick(c.userId!, i)
        if (!system?.pickImageFile) throw new AppError('CONFLICT', 'Elegir imágenes no está disponible')
        const source = await system.pickImageFile()
        if (source === null) return null
        return products.attachImage(c.userId!, productId, source)
      }
    },
    { channel: IPC.products.removeImage, access: 'session', run: (c, i) => products.removeImage(c.userId!, i) },
    { channel: IPC.products.discardImage, access: 'session', run: (c, i) => products.discardImage(c.userId!, i) },
    // Bloque 4A · exportación a Excel: permiso de lectura de productos; el libro se arma solo en Main.
    {
      channel: IPC.products.exportExcel,
      access: 'session',
      run: async (c) => {
        productExport.authorize(c.userId!)
        if (!system?.saveExcelFile) throw new AppError('CONFLICT', 'Guardar archivos no está disponible')
        const workbook = await productExport.build(c.userId!)
        const path = await system.saveExcelFile(workbook.suggestedName, workbook.buffer)
        if (path === null) return null
        productExport.logExport(c.userId!, win32.basename(path), workbook.rowCount, workbook.buffer.length)
        return path
      }
    }
  ]
}

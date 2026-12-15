import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '@shared/ipc'
import { isProductImageFileName, PRODUCT_IMAGE_MAX_BYTES, productImageUrl } from '@shared/product-image'
import type { Result } from '@shared/result'
import type { PickedProductImage, ProductDetailDto } from '@shared/types'
import { openDatabase, runMigrations } from '../../electron/database/connection'
import { seedDatabase } from '../../electron/database/seed'
import { allHandlers } from '../../electron/ipc'
import { createInvoker, type IpcDeps, type Logger } from '../../electron/ipc/handler'
import { FixedClock } from '../../electron/lib/time'
import { SessionManager } from '../../electron/session'
import { createServices, type Services } from '../../electron/services'
import { createMediaHandler, MEDIA_SCHEME_PRIVILEGES, resolveMediaRequest } from '../../electron/services/media-protocol'
import { detectImageType, ProductImageStore } from '../../electron/services/product-image.service'
import { auditActions, fastHasher, MIGRATIONS, SUPERADMIN, unitId } from '../helpers/test-app'
import { makeTempDir, openFilesUnder, removeTempDir } from '../helpers/temp-dir'

/** Bloque 4A · imágenes de producto: almacén en disco, protocolo pos-media y servicio/IPC. */

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)])
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 2)])
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x20, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(32, 3)])
const NAME = '0f8fad5b-d9cb-469f-a165-70867728950e.png'

let dir: string
let imagesDir: string
let sourceDir: string
beforeEach(() => {
  dir = makeTempDir('pos-img-')
  imagesDir = join(dir, 'product-images')
  sourceDir = join(dir, 'origen')
  mkdirSync(sourceDir)
})
afterEach(() => {
  // TEST-003: ningún descriptor puede quedar abierto (en Windows, rmSync fallaría con EPERM).
  expect(openFilesUnder(dir)).toEqual([])
  removeTempDir(dir)
})

const source = (name: string, data: Buffer) => {
  const path = join(sourceDir, name)
  writeFileSync(path, data)
  return path
}
/** Archivos en la carpeta servida (sin la subcarpeta de cuarentena) y en la cuarentena. */
const stored = () => (existsSync(imagesDir) ? readdirSync(imagesDir).filter((n) => n !== '.huerfanas').sort() : [])
const quarantined = () => (existsSync(join(imagesDir, '.huerfanas')) ? readdirSync(join(imagesDir, '.huerfanas')).sort() : [])

describe('nombres y URL de imagen (shared/product-image)', () => {
  it('solo acepta <uuid v4>.<png|jpg|webp> en minúsculas', () => {
    expect(isProductImageFileName(NAME)).toBe(true)
    expect(isProductImageFileName(NAME.replace('.png', '.webp'))).toBe(true)
    for (const bad of [
      '',
      '../' + NAME,
      '..\\' + NAME,
      'sub/' + NAME,
      NAME + '/x',
      NAME.toUpperCase(),
      NAME.replace('.png', '.gif'),
      NAME.replace('.png', '.jpeg'),
      NAME + '.partial',
      'C:\\fotos\\' + NAME,
      '/' + NAME,
      '0f8fad5b-d9cb-169f-a165-70867728950e.png', // no es v4
      'data:image/png;base64,AAAA'
    ]) {
      expect(isProductImageFileName(bad), bad).toBe(false)
    }
    expect(isProductImageFileName(null as unknown as string)).toBe(false)
  })

  it('productImageUrl arma pos-media://product/<archivo> o null', () => {
    expect(productImageUrl(NAME)).toBe(`pos-media://product/${NAME}`)
    expect(productImageUrl(null)).toBeNull()
    expect(productImageUrl('../x.png')).toBeNull()
  })

  it('detectImageType reconoce los magic bytes reales', () => {
    expect(detectImageType(PNG)).toBe('png')
    expect(detectImageType(JPG)).toBe('jpg')
    expect(detectImageType(WEBP)).toBe('webp')
    expect(detectImageType(Buffer.from('GIF89a......'))).toBeNull()
    expect(detectImageType(Buffer.from('RIFF\0\0\0\0WAVE'))).toBeNull()
    expect(detectImageType(Buffer.alloc(0))).toBeNull()
  })
})

describe('ProductImageStore', () => {
  it('importa PNG, JPG/JPEG y WebP con nombre UUID y copia exacta; el origen no cambia', () => {
    const store = new ProductImageStore(imagesDir)
    const png = store.importFrom(source('foto.PNG', PNG))
    const jpg = store.importFrom(source('foto.jpeg', JPG))
    const jpg2 = store.importFrom(source('foto.jpg', JPG))
    const webp = store.importFrom(source('foto.webp', WEBP))
    expect(png).toMatch(/\.png$/)
    expect(jpg).toMatch(/\.jpg$/)
    expect(jpg2).toMatch(/\.jpg$/)
    expect(webp).toMatch(/\.webp$/)
    for (const n of [png, jpg, jpg2, webp]) expect(isProductImageFileName(n)).toBe(true)
    expect(new Set([png, jpg, jpg2, webp]).size).toBe(4)
    expect(readFileSync(store.pathOf(png)!)).toEqual(PNG)
    expect(readFileSync(join(sourceDir, 'foto.PNG'))).toEqual(PNG)
    // Sin restos .partial.
    expect(stored()).toEqual([png, jpg, jpg2, webp].sort())
  })

  it('rechaza extensión no permitida, magic bytes falsos o que no coinciden, vacío, carpeta y ruta inexistente', () => {
    const store = new ProductImageStore(imagesDir)
    const rejects = (path: string, message: RegExp) => expect(() => store.importFrom(path)).toThrow(message)
    rejects(source('foto.gif', Buffer.from('GIF89a')), /Formato no permitido/)
    rejects(source('foto.svg', Buffer.from('<svg/>')), /Formato no permitido/)
    rejects(source('sin-extension', PNG), /Formato no permitido/)
    rejects(source('falso.png', Buffer.from('MZ\x90\x00 ejecutable disfrazado')), /no es una imagen/)
    rejects(source('html.webp', Buffer.from('<html><script>alert(1)</script></html>')), /no es una imagen/)
    rejects(source('mezcla.png', JPG), /no coincide con su extensión/)
    rejects(source('mezcla.jpg', WEBP), /no coincide con su extensión/)
    rejects(source('vacia.png', Buffer.alloc(0)), /vacía/)
    mkdirSync(join(sourceDir, 'carpeta.png'))
    rejects(join(sourceDir, 'carpeta.png'), /no es un archivo/)
    rejects(join(sourceDir, 'no-existe.png'), /No se pudo leer/)
    try {
      store.importFrom(source('otra.gif', Buffer.from('x')))
    } catch (e) {
      expect(e).toMatchObject({ code: 'VALIDATION', fields: { image: expect.any(String) } })
    }
    expect(stored()).toEqual([])
  })

  it('límite de 5 MB: exactamente 5 MB pasa; 5 MB + 1 byte se rechaza', () => {
    const store = new ProductImageStore(imagesDir)
    const exact = Buffer.alloc(PRODUCT_IMAGE_MAX_BYTES)
    PNG.copy(exact)
    const ok = store.importFrom(source('justo.png', exact))
    expect(readFileSync(store.pathOf(ok)!).length).toBe(PRODUCT_IMAGE_MAX_BYTES)
    const big = Buffer.alloc(PRODUCT_IMAGE_MAX_BYTES + 1)
    PNG.copy(big)
    expect(() => store.importFrom(source('grande.png', big))).toThrow(/5 MB/)
    expect(stored()).toEqual([ok])
  })

  it('pathOf solo resuelve nombres válidos de archivos regulares dentro de la carpeta', () => {
    const store = new ProductImageStore(imagesDir)
    const name = store.importFrom(source('a.png', PNG))
    expect(store.pathOf(name)).toBe(join(imagesDir, name))
    expect(store.pathOf(NAME)).toBeNull() // no existe
    expect(store.pathOf(`../origen/a.png`)).toBeNull()
    expect(store.pathOf(`..\\origen\\a.png`)).toBeNull()
    expect(store.pathOf(join(imagesDir, name))).toBeNull() // ruta absoluta
    mkdirSync(join(imagesDir, NAME)) // carpeta con nombre válido
    expect(store.pathOf(NAME)).toBeNull()
  })

  it('ronda 2: archivos ajenos o restos dentro de la carpeta nunca se resuelven ni se sirven', async () => {
    const store = new ProductImageStore(imagesDir)
    store.importFrom(source('a.png', PNG))
    const partial = '1b4e28ba-2fa1-41d2-883f-0016d3cca427.png.partial'
    for (const other of ['notas.txt', partial, 'PNG.png', 'pos_database.sqlite']) {
      writeFileSync(join(imagesDir, other), PNG)
      expect(store.pathOf(other), other).toBeNull()
      expect((await createMediaHandler(store)(new Request(`pos-media://product/${other}`))).status, other).toBe(404)
    }
  })

  it('remove borra, tolera archivo inexistente y no toca nombres inválidos', () => {
    const store = new ProductImageStore(imagesDir)
    const name = store.importFrom(source('a.png', PNG))
    writeFileSync(join(dir, 'fuera.png'), PNG)
    expect(store.remove('../fuera.png')).toBe(true)
    expect(existsSync(join(dir, 'fuera.png'))).toBe(true)
    expect(store.remove(null)).toBe(true)
    expect(store.remove(name)).toBe(true)
    expect(existsSync(join(imagesDir, name))).toBe(false)
    expect(store.remove(name)).toBe(true) // ya no existe: no falla
  })

  it('pruneOrphans manda a cuarentena lo no referenciado, borra .partial y deja lo ajeno', () => {
    const store = new ProductImageStore(imagesDir)
    expect(store.pruneOrphans(new Set())).toEqual({ quarantined: [], restored: [], purged: [] }) // carpeta inexistente
    const keep = store.importFrom(source('a.png', PNG))
    const orphan = store.importFrom(source('b.png', PNG))
    writeFileSync(join(imagesDir, `${NAME}.partial`), PNG)
    writeFileSync(join(imagesDir, 'notas.txt'), 'ajeno')
    expect(store.pruneOrphans(new Set([keep]))).toEqual({ quarantined: [orphan], restored: [], purged: [`${NAME}.partial`] })
    expect(stored()).toEqual([keep, 'notas.txt'].sort())
    expect(quarantined()).toEqual([orphan])
    // En cuarentena no se sirve.
    expect(store.pathOf(orphan)).toBeNull()
  })

  it('ronda 2: restaurar un respaldo que vuelve a usar una imagen la recupera; la cuarentena vence a los 30 días', () => {
    const store = new ProductImageStore(imagesDir)
    const t0 = Date.parse('2026-12-01T12:00:00.000Z')
    const a = store.importFrom(source('a.png', PNG))
    const b = store.importFrom(source('b.webp', WEBP))
    // Arranque con una base que ya no las usa: ambas a cuarentena.
    expect(store.pruneOrphans(new Set(), t0).quarantined.sort()).toEqual([a, b].sort())
    expect(stored()).toEqual([])
    // Se restaura un respaldo que usa `a`: vuelve a la carpeta, intacta, y se sirve otra vez.
    expect(store.pruneOrphans(new Set([a]), t0 + 1000)).toEqual({ quarantined: [], restored: [a], purged: [] })
    expect(readFileSync(store.pathOf(a)!)).toEqual(PNG)
    // 29 días después `b` sigue; a los 31 se borra.
    expect(store.pruneOrphans(new Set([a]), t0 + 29 * 86_400_000).purged).toEqual([])
    expect(store.pruneOrphans(new Set([a]), t0 + 31 * 86_400_000).purged).toEqual([b])
    expect(quarantined()).toEqual([])
    // Archivos ajenos dentro de la cuarentena no se tocan.
    writeFileSync(join(store.quarantineDirectory, 'leeme.txt'), 'x')
    store.pruneOrphans(new Set([a]), t0 + 400 * 86_400_000)
    expect(quarantined()).toEqual(['leeme.txt'])
  })

  it('ronda 2: retire mueve a la cuarentena con fecha de hoy; tolera inexistentes e inválidos', () => {
    const store = new ProductImageStore(imagesDir)
    const a = store.importFrom(source('a.png', PNG))
    writeFileSync(join(dir, 'fuera.png'), PNG)
    store.retire('../fuera.png')
    store.retire(null)
    store.retire(NAME)
    expect(existsSync(join(dir, 'fuera.png'))).toBe(true)
    const now = Date.parse('2027-01-01T00:00:00.000Z')
    store.retire(a, now)
    expect(stored()).toEqual([])
    expect(quarantined()).toEqual([a])
    // La retención cuenta desde que se retiró, no desde que se eligió.
    expect(store.pruneOrphans(new Set(), now + 29 * 86_400_000).purged).toEqual([])
    expect(store.pruneOrphans(new Set(), now + 31 * 86_400_000).purged).toEqual([a])
  })
})

describe('protocolo pos-media://product/<archivo>', () => {
  let store: ProductImageStore
  let name: string
  beforeEach(() => {
    store = new ProductImageStore(imagesDir)
    name = store.importFrom(source('a.webp', WEBP))
    // Archivo sensible fuera de la carpeta de imágenes.
    writeFileSync(join(dir, 'pos_database.sqlite'), 'secreto')
  })

  it('privilegios: estándar y seguro, sin bypass de CSP, fetch ni CORS', () => {
    expect(MEDIA_SCHEME_PRIVILEGES).toEqual({
      scheme: 'pos-media',
      privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false, stream: false, bypassCSP: false }
    })
  })

  it('resuelve solo archivos válidos del host product', () => {
    expect(resolveMediaRequest(`pos-media://product/${name}`, 'GET', store)).toEqual({ status: 200, path: join(imagesDir, name), mime: 'image/webp' })
    const cases: Array<[string, number]> = [
      [`pos-media://product/../pos_database.sqlite`, 404],
      [`pos-media://product/..%2Fpos_database.sqlite`, 404],
      [`pos-media://product/%2e%2e/pos_database.sqlite`, 404],
      [`pos-media://product/..%5Cpos_database.sqlite`, 404],
      [`pos-media://product/sub/${name}`, 404],
      [`pos-media://product/${name}/extra`, 404],
      [`pos-media://product/${name.replace('.webp', '%2Ewebp')}`, 404],
      [`pos-media://product/${NAME}`, 404], // válido pero inexistente
      [`pos-media://product/`, 404],
      [`pos-media://otro/${name}`, 403],
      [`pos-media://user:pw@product/${name}`, 403],
      [`pos-media://product:8080/${name}`, 403],
      [`pos-media://product/${name}?x=1`, 400],
      [`pos-media://product/${name}#x`, 400],
      [`file:///${join(imagesDir, name)}`, 400],
      ['no es url', 400]
    ]
    for (const [url, status] of cases) expect(resolveMediaRequest(url, 'GET', store).status, url).toBe(status)
    expect(resolveMediaRequest(`pos-media://product/${name}`, 'POST', store).status).toBe(405)
    expect(resolveMediaRequest(`pos-media://product/${name}`, 'PUT', store).status).toBe(405)
  })

  it('el manejador responde la imagen con su tipo, nosniff y no-store; errores sin cuerpo', async () => {
    const handle = createMediaHandler(store)
    const ok = await handle(new Request(`pos-media://product/${name}`))
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toBe('image/webp')
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff')
    expect(ok.headers.get('cache-control')).toBe('no-store')
    expect(Buffer.from(await ok.arrayBuffer())).toEqual(WEBP)
    const head = await handle(new Request(`pos-media://product/${name}`, { method: 'HEAD' }))
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe(String(WEBP.length))
    const traversal = await handle(new Request(`pos-media://product/..%2Fpos_database.sqlite`))
    expect(traversal.status).toBe(404)
    expect(await traversal.text()).toBe('')
    expect((await handle(new Request(`pos-media://product/${name}`, { method: 'POST' }))).status).toBe(405)
    // Borrado entre la validación y la lectura: 404, sin excepción.
    store.remove(name)
    expect((await handle(new Request(`pos-media://product/${name}`))).status).toBe(404)
  })
})

describe('ProductService e IPC de imágenes', () => {
  let services: Services
  let close: () => void
  let superadminId: number
  let picked: string | null

  beforeEach(async () => {
    const clock = new FixedClock('2026-12-09T18:00:00.000Z')
    const handle = openDatabase(':memory:')
    runMigrations(handle, MIGRATIONS)
    seedDatabase(handle, clock.now().toISOString())
    services = createServices(handle, clock, fastHasher, undefined, { productImagesDir: imagesDir })
    close = () => handle.close()
    await services.auth.createInitialSuperadmin(SUPERADMIN)
    superadminId = services.ctx.repos.users.findByUsername(SUPERADMIN.username)!.id
    picked = null
  })
  afterEach(() => close())

  const setup = () => {
    const logger: Logger = { info: () => {}, error: () => {} }
    const deps: IpcDeps = {
      services,
      session: new SessionManager(services.ctx.clock, () => 30),
      logger,
      system: { pickBackupFile: async () => null, restartAfterRestore: () => {}, pickImageFile: async () => picked }
    }
    const invoke = createInvoker(deps)
    const handlers = new Map(allHandlers(deps).map((d) => [d.channel, invoke(d)]))
    const call = async <T,>(channel: string, input?: unknown) => (await handlers.get(channel)!(input)) as Result<T>
    return { deps, call }
  }
  const app = () => ({ handle: services.ctx.handle })
  const pza = () => unitId({ services }, 'pza')

  it('alta con imagen preparada, cambio, quitar y limpieza de archivos', async () => {
    const { call } = setup()
    expect(await call(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })).toMatchObject({ ok: true })

    // Diálogo cancelado: nada cambia.
    expect(await call(IPC.products.pickImage)).toEqual({ ok: true, data: null })

    // Alta: la imagen se prepara y `create` la consume.
    picked = source('alta.png', PNG)
    const stagedR = await call<PickedProductImage>(IPC.products.pickImage, { productId: null })
    expect(stagedR.ok).toBe(true)
    const staged = (stagedR as { data: PickedProductImage }).data
    expect(staged.product).toBeNull()
    const created = await call<ProductDetailDto>(IPC.products.create, { name: 'Jabón', unitId: pza(), salePrice: 2500, imageFileName: staged.fileName })
    expect(created).toMatchObject({ ok: true, data: { imagePath: staged.fileName } })
    const productId = (created as { data: ProductDetailDto }).data.id
    // Ya consumida: no se puede reutilizar en otra alta.
    expect(await call(IPC.products.create, { name: 'Otro', unitId: pza(), salePrice: 100, imageFileName: staged.fileName })).toMatchObject({
      ok: false,
      code: 'VALIDATION'
    })

    // Cambio: asigna la nueva y retira la anterior a la cuarentena (ya no se sirve).
    picked = source('nueva.jpg', JPG)
    const changed = await call<PickedProductImage>(IPC.products.pickImage, { productId })
    const next = (changed as { data: PickedProductImage }).data
    expect(next.product).toMatchObject({ id: productId, imagePath: next.fileName })
    expect(stored()).toEqual([next.fileName])
    expect(quarantined()).toEqual([staged.fileName])
    // Búsqueda y detalle devuelven el nombre relativo, nunca una ruta absoluta.
    const search = services.products.search(superadminId, { query: 'Jabón' })
    expect(search.items[0]!.imagePath).toBe(next.fileName)

    // Quitar: limpia la columna y retira el archivo; repetir no falla.
    expect(await call(IPC.products.removeImage, { productId })).toMatchObject({ ok: true, data: { imagePath: null } })
    expect(stored()).toEqual([])
    expect(quarantined()).toEqual([staged.fileName, next.fileName].sort())
    expect(await call(IPC.products.removeImage, { productId })).toMatchObject({ ok: true, data: { imagePath: null } })

    const actions = auditActions(app())
    expect(actions.filter((a) => a === 'product.image_changed')).toHaveLength(1)
    expect(actions.filter((a) => a === 'product.image_removed')).toHaveLength(1)
  })

  it('ronda 2: si falla la transacción al asignar, la copia nueva se borra y la imagen anterior sigue', async () => {
    const productId = services.products.create(superadminId, { name: 'Jabón', unitId: pza(), salePrice: 2500 }).id
    const first = services.products.attachImage(superadminId, productId, source('a.png', PNG)).fileName
    const update = vi.spyOn(services.ctx.repos.products, 'update').mockImplementationOnce(() => {
      throw new Error('SQLITE_BUSY simulado')
    })
    expect(() => services.products.attachImage(superadminId, productId, source('b.jpg', JPG))).toThrow('SQLITE_BUSY simulado')
    expect(update).toHaveBeenCalledTimes(1)
    expect(stored()).toEqual([first])
    expect(services.products.get(superadminId, { productId }).imagePath).toBe(first)
  })

  it('imagen inválida desde el diálogo: VALIDATION y nada guardado', async () => {
    const { call } = setup()
    await call(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    const productId = services.products.create(superadminId, { name: 'Jabón', unitId: pza(), salePrice: 2500 }).id
    picked = source('falsa.png', Buffer.from('no soy png'))
    expect(await call(IPC.products.pickImage, { productId })).toMatchObject({ ok: false, code: 'VALIDATION' })
    expect(stored()).toEqual([])
    expect(services.products.get(superadminId, { productId }).imagePath).toBeNull()
  })

  it('producto inexistente: NOT_FOUND antes de abrir el diálogo', async () => {
    const { call, deps } = setup()
    await call(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    let opened = 0
    const original = source('a.png', PNG)
    deps.system!.pickImageFile = async () => {
      opened++
      return original
    }
    expect(await call(IPC.products.pickImage, { productId: 9999 })).toMatchObject({ ok: false, code: 'NOT_FOUND' })
    expect(opened).toBe(0)
    expect(stored()).toEqual([])
  })

  it('RBAC: sin products.manage no se elige, quita ni descarta; el Renderer no puede mandar rutas', async () => {
    const sellerId = (
      await services.users.create(superadminId, { username: 'cajero', fullName: 'Cajero', roleKey: 'seller', temporaryPassword: 'Temporal123' })
    ).id
    const productId = services.products.create(superadminId, { name: 'Jabón', unitId: pza(), salePrice: 2500 }).id
    expect(() => services.products.authorizeImagePick(sellerId, { productId })).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }))
    expect(() => services.products.removeImage(sellerId, { productId })).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }))
    expect(() => services.products.discardImage(sellerId, { fileName: NAME })).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }))
    // Esquemas: ni rutas ni nombres arbitrarios.
    expect(() => services.products.authorizeImagePick(superadminId, { productId: 'C:\\x.png' })).toThrow()
    expect(() => services.products.discardImage(superadminId, { fileName: '../pos_database.sqlite' })).toThrow()
    expect(() =>
      services.products.create(superadminId, { name: 'Ruta', unitId: pza(), salePrice: 1, imageFileName: 'C:\\Windows\\win.ini' })
    ).toThrow(/Imagen inválida/)
    // Un nombre válido que no se preparó en esta sesión no se acepta.
    expect(() => services.products.create(superadminId, { name: 'Otro producto', unitId: pza(), salePrice: 1, imageFileName: NAME })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' })
    )
  })

  it('discardImage solo borra la imagen preparada por el mismo usuario; prune limpia lo no guardado', async () => {
    const adminId = (
      await services.users.create(superadminId, { username: 'admin2', fullName: 'Admin', roleKey: 'admin', temporaryPassword: 'Temporal123' })
    ).id
    const mine = services.products.attachImage(superadminId, null, source('a.png', PNG)).fileName
    const other = services.products.attachImage(superadminId, null, source('b.png', PNG)).fileName
    // Otro usuario no puede descartar (ni usar) la imagen preparada por el primero.
    expect(services.products.discardImage(adminId, { fileName: mine })).toBeNull()
    expect(stored()).toContain(mine)
    expect(() => services.products.create(adminId, { name: 'Otro producto', unitId: pza(), salePrice: 1, imageFileName: mine })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' })
    )
    services.products.discardImage(superadminId, { fileName: mine })
    expect(stored()).toEqual([other])
    // Al siguiente arranque, lo no referenciado se limpia.
    const product = services.products.create(superadminId, { name: 'Con foto', unitId: pza(), salePrice: 1, imageFileName: other })
    const loose = services.products.attachImage(superadminId, null, source('c.png', PNG)).fileName
    expect(services.products.pruneOrphanImages()).toEqual({ quarantined: [loose], restored: [], purged: [] })
    expect(stored()).toEqual([product.imagePath])
  })

  it('sin carpeta de imágenes configurada: CONFLICT y prune sin efecto', async () => {
    const clock = new FixedClock('2026-12-09T18:00:00.000Z')
    const handle = openDatabase(':memory:')
    try {
      runMigrations(handle, MIGRATIONS)
      seedDatabase(handle, clock.now().toISOString())
      const bare = createServices(handle, clock, fastHasher)
      await bare.auth.createInitialSuperadmin(SUPERADMIN)
      const id = bare.ctx.repos.users.findByUsername(SUPERADMIN.username)!.id
      expect(() => bare.products.authorizeImagePick(id, null)).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
      expect(bare.products.pruneOrphanImages()).toEqual({ quarantined: [], restored: [], purged: [] })
    } finally {
      handle.close()
    }
  })

  it('sin acción de sistema pickImageFile: CONFLICT', async () => {
    const { deps } = setup()
    const invoke = createInvoker({ ...deps, system: undefined })
    const loginH = allHandlers({ ...deps, system: undefined }).find((h) => h.channel === IPC.auth.login)!
    const pick = allHandlers({ ...deps, system: undefined }).find((h) => h.channel === IPC.products.pickImage)!
    await invoke(loginH)({ username: SUPERADMIN.username, password: SUPERADMIN.password })
    expect(await invoke(pick)({ productId: null })).toMatchObject({ ok: false, code: 'CONFLICT' })
  })

  it('la columna image_path rechaza rutas, traversal y otros formatos (CHECK en SQLite)', () => {
    const productId = services.products.create(superadminId, { name: 'Jabón', unitId: pza(), salePrice: 2500 }).id
    const set = (value: string | null) => services.ctx.handle.sqlite.prepare('UPDATE products SET image_path = ? WHERE id = ?').run(value, productId)
    expect(() => set(NAME)).not.toThrow()
    expect(() => set(null)).not.toThrow()
    // Ronda 2: un nombre de 40 caracteres con `..` y sin separadores lo rechaza la regla NOT LIKE '%..%'.
    const dots = 'a'.repeat(33) + '..x.png'
    expect(dots).toHaveLength(40)
    expect(() => set(dots)).toThrow(/CHECK/)
    for (const bad of ['../' + NAME.slice(3), 'C:\\img\\' + NAME, 'a/b.png', NAME.replace('.png', '.gif'), '..'.padEnd(40, 'a') + '.png']) {
      expect(() => set(bad), bad).toThrow(/CHECK/)
    }
  })
})

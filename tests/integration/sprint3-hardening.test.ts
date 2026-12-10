import { copyFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IPC } from '@shared/ipc'
import { divRoundHalfUp, MoneyError, mulDivRoundHalfUp } from '@shared/money'
import { refundAmount, splitRefundAmount } from '@shared/refund'
import type { Result } from '@shared/result'
import { saveCsvSchema } from '@shared/schemas'
import type { SaleDto } from '@shared/types'
import { openDatabase, runMigrations, type DatabaseHandle } from '../../electron/database/connection'
import { seedDatabase } from '../../electron/database/seed'
import { allHandlers } from '../../electron/ipc'
import { createInvoker, type IpcDeps, type Logger } from '../../electron/ipc/handler'
import { FixedClock } from '../../electron/lib/time'
import { createServices, type Services } from '../../electron/services'
import { realPath } from '../../electron/services/backup.service'
import { AppError } from '../../electron/services/errors'
import { SessionManager } from '../../electron/session'
import { makeTempDir, removeTempDir } from '../helpers/temp-dir'
import { createTestApp, DEFAULT_PASSWORD, fastHasher, MIGRATIONS, SUPERADMIN, type TestApp, unitId } from '../helpers/test-app'

async function codeOf(fn: () => unknown): Promise<string> {
  try {
    await fn()
    return 'OK'
  } catch (e) {
    if (e instanceof AppError) return e.code
    if (e instanceof MoneyError) return 'MONEY'
    if (e && typeof e === 'object' && 'issues' in e) return 'ZOD'
    throw e
  }
}

/** Referencia independiente: a·b/c half-up con BigInt. */
const exact = (a: number, b: number, c: number) => {
  const n = BigInt(a) * BigInt(b)
  const d = BigInt(c)
  return Number((2n * n + d) / (2n * d))
}

describe('BE-S3-001: devoluciones en enteros exactos', () => {
  it('mulDivRoundHalfUp: producto mayor que 2^53, medios centavos y errores', () => {
    // lineTotal × qty ≈ 9e18: con punto flotante se perderían dígitos.
    expect(mulDivRoundHalfUp(9_000_000_000_000, 999_999, 1_000_000)).toBe(8_999_991_000_000)
    expect(mulDivRoundHalfUp(5, 1, 2)).toBe(3)
    expect(mulDivRoundHalfUp(3, 1, 2)).toBe(2)
    expect(mulDivRoundHalfUp(7, 1, 4)).toBe(2)
    expect(mulDivRoundHalfUp(-5, 1, 2)).toBe(-3)
    expect(mulDivRoundHalfUp(0, 7, 3)).toBe(0)
    expect(mulDivRoundHalfUp(-1, 1, 3)).toBe(0)
    // Casos en que Math.round(a*b/c) se equivoca por un centavo.
    expect(Math.round((9007199254740007 * 1) / 3)).not.toBe(exact(9007199254740007, 1, 3))
    expect(mulDivRoundHalfUp(9007199254740007, 1, 3)).toBe(3002399751580002)
    expect(Math.round((9007199254740014 * 3) / 4)).not.toBe(exact(9007199254740014, 3, 4))
    expect(mulDivRoundHalfUp(9007199254740014, 3, 4)).toBe(6755399441055011)
    expect(() => mulDivRoundHalfUp(1.5, 1, 1)).toThrow(MoneyError)
    expect(() => mulDivRoundHalfUp(1, Number.MAX_SAFE_INTEGER + 1, 1)).toThrow(MoneyError)
    expect(() => mulDivRoundHalfUp(1, 1, 0)).toThrow(/divisor/)
    expect(() => mulDivRoundHalfUp(1, 1, -1)).toThrow(/divisor/)
    expect(() => mulDivRoundHalfUp(Number.MAX_SAFE_INTEGER, 2, 1)).toThrow(/fuera de rango/)
    expect(() => mulDivRoundHalfUp(-Number.MAX_SAFE_INTEGER, 2, 1)).toThrow(/fuera de rango/)
    // Alineado con divRoundHalfUp cuando b = 1.
    for (const [n, d] of [[5, 2], [-5, 2], [1, 3], [2, 3], [-2, 3]] as const) expect(mulDivRoundHalfUp(n, 1, d)).toBe(divRoundHalfUp(n, d))
  })

  it('refundAmount: valores grandes exactos, .5 hacia arriba y saldo final', () => {
    expect(refundAmount(9_000_000_000_000, 1_000_000_000, 0, 0, 999_999_999)).toBe(exact(9_000_000_000_000, 999_999_999, 1_000_000_000))
    expect(refundAmount(9007199254740014, 4, 0, 0, 3)).toBe(6755399441055011)
    expect(refundAmount(5, 2, 0, 0, 1)).toBe(3)
    expect(refundAmount(5, 2, 1, 3, 1)).toBe(2)
    expect(refundAmount(100, 3, 0, 0, 1)).toBe(33)
    expect(refundAmount(100, 3, 2, 67, 1)).toBe(33)
    // Nunca más que el saldo de la línea.
    expect(refundAmount(10, 4, 2, 9, 1)).toBe(1)
  })

  it('splitRefundAmount: reingreso half-up exacto y la merma se lleva el resto', () => {
    expect(splitRefundAmount(1001, 500, 1000)).toEqual({ restocked: 501, wasted: 500 })
    expect(splitRefundAmount(5, 1, 2)).toEqual({ restocked: 3, wasted: 2 })
    expect(splitRefundAmount(100, 1, 3)).toEqual({ restocked: 33, wasted: 67 })
    expect(splitRefundAmount(100, 3, 3)).toEqual({ restocked: 100, wasted: 0 })
    expect(splitRefundAmount(100, 0, 3)).toEqual({ restocked: 0, wasted: 100 })
    // amount × reingresado > 2^53: Math.round daría otro centavo.
    expect(splitRefundAmount(9007199254740014, 3, 4)).toEqual({ restocked: 6755399441055011, wasted: 2251799813685003 })
    expect(splitRefundAmount(9007199254740007, 1, 3)).toEqual({ restocked: 3002399751580002, wasted: 6004799503160005 })
  })

  it('devolución con merma parcial: las partidas suman el importe y el reingreso redondea half-up', async () => {
    const app = await createTestApp()
    try {
      const adminId = await app.createUser('admin', 'gerente')
      const kg = app.services.products.create(adminId, { name: 'Queso', unitId: unitId(app, 'kg'), salePrice: 1001, isPerishable: true })
      // FEFO: la venta toma primero el lote que caduca antes; la devolución regresa del último al primero.
      app.services.inventory.receive(adminId, {
        items: [
          { productId: kg.id, qty: 500, unitCost: 600, expiresAt: '2026-12-12' },
          { productId: kg.id, qty: 500, unitCost: 600, expiresAt: '2026-12-30' }
        ]
      })
      app.services.cash.open(adminId, { openingAmount: 5000 })
      const sale = (await app.services.sales.complete(adminId, { lines: [{ productId: kg.id, qty: 1000 }], payments: { cashReceived: 1001, transfers: [] } })).sale
      expect(sale.total).toBe(1001)
      // El lote del 12 de diciembre ya caducó: esa mitad se vuelve merma.
      app.clock.set('2026-12-14T18:00:00.000Z')
      const result = await app.services.refunds.refund(adminId, {
        saleId: sale.id,
        lines: [{ saleDetailId: sale.lines[0]!.id, qty: 1000, restock: true }],
        method: 'cash',
        reason: 'Cliente devolvió'
      })
      const items = app.handle.sqlite
        .prepare('SELECT qty, amount, restock FROM refund_items WHERE refund_id = ? ORDER BY restock DESC')
        .all(result.refund.id) as Array<{ qty: number; amount: number; restock: number }>
      expect(items).toEqual([
        { qty: 500, amount: 501, restock: 1 },
        { qty: 500, amount: 500, restock: 0 }
      ])
    } finally {
      app.close()
    }
  })})

describe('BE-S3-003: nombre de archivo CSV', () => {
  it('rechaza . y .. además de los caracteres reservados', () => {
    for (const bad of ['.', '..', ' .. ', 'a/b.csv', 'C:x.csv', '']) {
      expect(saveCsvSchema.safeParse({ suggestedName: bad, content: 'x', report: 'sales' }).success).toBe(false)
    }
    for (const good of ['ventas.csv', '...csv', '.oculto.csv', 'a..b.csv']) {
      expect(saveCsvSchema.safeParse({ suggestedName: good, content: 'x', report: 'sales' }).success).toBe(true)
    }
  })
})

describe('INT-S3-001: quien cancela o devuelve puede abrir ventas ajenas', () => {
  let app: TestApp
  let otherSeller: number
  let viewer: number
  let saleId: number
  let folio: string
  let productId: number

  beforeEach(async () => {
    app = await createTestApp()
    const adminId = await app.createUser('admin', 'gerente')
    otherSeller = await app.createUser('seller', 'vende1')
    viewer = await app.createUser('seller', 'vende2')
    const p = app.services.products.create(adminId, { name: 'Pan', unitId: unitId(app, 'pza'), salePrice: 500 })
    app.services.inventory.receive(adminId, { items: [{ productId: p.id, qty: 10, unitCost: 300 }] })
    app.services.cash.open(adminId, { openingAmount: 0 })
    const s = (await app.services.sales.complete(otherSeller, { lines: [{ productId: p.id, qty: 1 }], payments: { cashReceived: 500, transfers: [] } })).sale
    saleId = s.id
    productId = p.id
    folio = s.folio!
  })
  afterEach(() => app.close())

  const setSellerPermissions = (keys: string[]) =>
    app.services.users.setRolePermissions(app.superadminId, { roleKey: 'seller', permissionKeys: keys })

  async function ipcAs(username: string) {
    const logger: Logger = { info: () => {}, error: () => {} }
    const deps: IpcDeps = { services: app.services, session: new SessionManager(app.clock, () => 30), logger }
    const invoke = createInvoker(deps)
    const handlers = new Map(allHandlers(deps).map((d) => [d.channel, invoke(d)]))
    const call = async <T,>(channel: string, input?: unknown) => (await handlers.get(channel)!(input)) as Result<T>
    const login = await call<{ mustChangePassword: boolean }>(IPC.auth.login, { username, password: DEFAULT_PASSWORD })
    if (!login.ok) throw new Error(login.message)
    if (login.data.mustChangePassword) {
      await call(IPC.auth.changePassword, { currentPassword: DEFAULT_PASSWORD, newPassword: 'NuevaClave123' })
    }
    return call
  }

  it('sin sales.refund ni sales.cancel: folio, detalle y ticket de otro cajero se rechazan', async () => {
    const call = await ipcAs('vende2')
    expect(await call(IPC.sales.findByFolio, { folio })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(await call(IPC.sales.get, { saleId })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(await call(IPC.tickets.preview, { saleId })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    // La lista de la caja sigue limitada a las ventas propias.
    expect(app.services.sales.list(viewer, {})).toEqual([])
  })

  for (const permission of ['sales.refund', 'sales.cancel']) {
    it(`con ${permission} (sin reports.global): busca por folio, abre el detalle y el ticket`, async () => {
      setSellerPermissions(['products.view', 'sales.create', 'reports.own', permission])
      const call = await ipcAs('vende2')
      const found = await call<SaleDto>(IPC.sales.findByFolio, { folio })
      expect(found).toMatchObject({ ok: true, data: { id: saleId } })
      expect(await call<SaleDto>(IPC.sales.get, { saleId })).toMatchObject({ ok: true, data: { folio, userId: otherSeller } })
      const preview = await call<{ html: string }>(IPC.tickets.preview, { saleId })
      expect(preview.ok && preview.data.html).toContain(folio)
      expect(app.services.sales.list(viewer, {})).toEqual([])
    })
  }

  it('ventas en espera ajenas: ni sales.refund ni sales.cancel las abren; reports.global sí', async () => {
    const held = app.services.sales.hold(otherSeller, { lines: [{ productId, qty: 1 }] })
    setSellerPermissions(['products.view', 'sales.create', 'reports.own', 'sales.refund', 'sales.cancel'])
    expect(await codeOf(() => app.services.sales.get(viewer, { saleId: held.id }))).toBe('FORBIDDEN')
    expect(await codeOf(() => app.services.tickets.build(viewer, { saleId: held.id }, false))).toBe('FORBIDDEN')
    // El dueño de la venta en espera sí la ve; con reports.global también.
    expect(app.services.sales.get(otherSeller, { saleId: held.id }).status).toBe('held')
    expect(app.services.sales.get(app.superadminId, { saleId: held.id }).status).toBe('held')
  })

  it('reimpresión de un ticket ajeno con sales.refund: permitida y registrada en auditoría', async () => {
    setSellerPermissions(['products.view', 'sales.create', 'reports.own', 'sales.refund'])
    expect(app.services.tickets.build(viewer, { saleId }, true).folio).toBe(folio)
    const row = app.handle.sqlite
      .prepare(`SELECT user_id AS u, entity_id AS e FROM audit_logs WHERE action = 'sale.ticket_reprinted'`)
      .get() as { u: number; e: number }
    expect(row).toEqual({ u: viewer, e: saleId })
  })

  it('solo con sales.refund (sin sales.create ni reportes) también puede consultar la venta', async () => {
    setSellerPermissions(['sales.refund'])
    expect(app.services.refunds.findByFolio(viewer, { folio }).id).toBe(saleId)
    expect(app.services.sales.get(viewer, { saleId }).id).toBe(saleId)
    expect(app.services.tickets.build(viewer, { saleId }, false).folio).toBe(folio)
    setSellerPermissions(['products.view'])
    expect(await codeOf(() => app.services.sales.get(viewer, { saleId }))).toBe('FORBIDDEN')
    expect(await codeOf(() => app.services.tickets.build(viewer, { saleId }, false))).toBe('FORBIDDEN')
    expect(await codeOf(() => app.services.refunds.findByFolio(viewer, { folio }))).toBe('FORBIDDEN')
  })
})

interface FileApp {
  dir: string
  dbFile: string
  handle: DatabaseHandle
  services: Services
  superadminId: number
  adminId: number
}

async function createFileApp(dir: string): Promise<FileApp> {
  const dbFile = join(dir, 'pos_database.sqlite')
  const clock = new FixedClock('2026-12-09T18:00:00.000Z')
  const handle = openDatabase(dbFile)
  runMigrations(handle, MIGRATIONS)
  seedDatabase(handle, clock.now().toISOString())
  const services = createServices(handle, clock, fastHasher, { dbFile, defaultDirectory: join(dir, 'Respaldos') })
  await services.auth.createInitialSuperadmin(SUPERADMIN)
  const superadminId = services.ctx.repos.users.findByUsername(SUPERADMIN.username)!.id
  const adminId = (await services.users.create(superadminId, { username: 'gerente', fullName: 'Gerente', roleKey: 'admin', temporaryPassword: DEFAULT_PASSWORD })).id
  return { dir, dbFile, handle, services, superadminId, adminId }
}

describe('SEC-S3-001: archivos externos solo si salieron del diálogo nativo', () => {
  let dir: string
  let app: FileApp
  let external: string

  beforeEach(async () => {
    dir = makeTempDir('pos-sec-')
    app = await createFileApp(dir)
    const b = await app.services.backups.createManual(app.adminId)
    mkdirSync(join(dir, 'usb'))
    external = join(dir, 'usb', 'copia.sqlite')
    copyFileSync(b.filePath, external)
  })
  afterEach(() => {
    if (app.handle.sqlite.open) app.handle.close()
    removeTempDir(dir)
  })

  const pick = (path: string | null, userId = app.superadminId) => app.services.backups.pickExternalFile(userId, async () => path)
  const inspect = (filePath: string, userId = app.superadminId) => codeOf(() => app.services.backups.inspect(userId, { filePath }))
  const restore = (filePath: string) => codeOf(() => app.services.backups.restore(app.superadminId, { filePath, confirmation: 'RESTAURAR' }))

  it('ruta no aprobada: inspect y restore responden FORBIDDEN sin tocar la base', async () => {
    expect(await inspect(external)).toBe('FORBIDDEN')
    expect(await restore(external)).toBe('FORBIDDEN')
    // Ni siquiera revela si una ruta arbitraria existe.
    expect(await inspect(join(dir, 'no-existe.sqlite'))).toBe('FORBIDDEN')
    expect(await inspect('C:\\Windows\\System32\\config\\SAM')).toBe(process.platform === 'win32' ? 'FORBIDDEN' : 'VALIDATION')
    expect(app.handle.sqlite.open).toBe(true)
    expect(app.services.backups.list(app.superadminId).some((b) => b.trigger === 'pre_restore')).toBe(false)
  })

  /** El catálogo no deja dar backups.restore a otro rol; para probar el aislamiento se concede por SQL. */
  const setAdminRestore = (granted: boolean) => {
    const db = app.handle.sqlite
    const roleId = (db.prepare(`SELECT id FROM roles WHERE key = 'admin'`).get() as { id: number }).id
    const permId = (db.prepare(`SELECT id FROM permissions WHERE key = 'backups.restore'`).get() as { id: number }).id
    if (granted) db.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)').run(roleId, permId)
    else db.prepare('DELETE FROM role_permissions WHERE role_id = ? AND permission_id = ?').run(roleId, permId)
  }

  it('la aprobación es por usuario: otro usuario con backups.restore no puede usar la de otro', async () => {
    setAdminRestore(true)
    await pick(external)
    expect(await inspect(external)).toBe('OK')
    expect(await inspect(external, app.adminId)).toBe('FORBIDDEN')
    await pick(external, app.adminId)
    expect(await inspect(external, app.adminId)).toBe('OK')
  })

  it('si pierde backups.restore después de aprobar, ya no puede inspeccionar el archivo externo', async () => {
    setAdminRestore(true)
    await pick(external, app.adminId)
    expect(await inspect(external, app.adminId)).toBe('OK')
    setAdminRestore(false)
    expect(await inspect(external, app.adminId)).toBe('FORBIDDEN')
  })

  it('admin con solo backups.create: no inspecciona archivos externos ni puede aprobarlos', async () => {
    expect(await codeOf(() => pick(external, app.adminId))).toBe('FORBIDDEN')
    await pick(external)
    expect(await inspect(external, app.adminId)).toBe('FORBIDDEN')
    // Del historial sí puede verificar.
    const own = app.services.backups.list(app.adminId)[0]!
    expect((await app.services.backups.inspect(app.adminId, { backupId: own.id })).restorable).toBe(true)
  })

  it('aprobada por el diálogo: se inspecciona y restaura; variantes de la misma ruta se aceptan', async () => {
    expect(await pick(external)).toBe(external)
    expect((await app.services.backups.inspect(app.superadminId, { filePath: external })).restorable).toBe(true)
    const dotted = join(dir, 'usb', '..', 'usb', 'copia.sqlite')
    expect(await inspect(dotted)).toBe('OK')
    if (process.platform === 'win32') {
      const upper = await app.services.backups.inspect(app.superadminId, { filePath: external.toUpperCase() })
      expect(upper.filePath).toBe(realPath(external))
    }
    expect(await restore(external)).toBe('OK')
    expect(app.handle.sqlite.open).toBe(false)
  })

  it('diálogo cancelado, ruta relativa, archivo inexistente o borrado después', async () => {
    expect(await pick(null)).toBeNull()
    expect(await codeOf(() => pick('rel\\x.sqlite'))).toBe('VALIDATION')
    expect(await codeOf(() => pick(join(dir, 'no-existe.sqlite')))).toBe('NOT_FOUND')
    expect(await inspect('rel/x.sqlite')).toBe('VALIDATION')
    await pick(external)
    rmSync(external)
    expect(await inspect(external)).toBe('NOT_FOUND')
    // Una carpeta aprobada no es un archivo de respaldo.
    const folder = join(dir, 'usb')
    await pick(folder)
    expect(await inspect(folder)).toBe('NOT_FOUND')
  })

  it('si la ruta aprobada pasa a apuntar a otro archivo (junction cambiada), se rechaza', async () => {
    const a = join(dir, 'a')
    const b = join(dir, 'b')
    mkdirSync(a)
    mkdirSync(b)
    copyFileSync(external, join(a, 'r.sqlite'))
    writeFileSync(join(b, 'r.sqlite'), 'otro archivo')
    const link = join(dir, 'enlace')
    symlinkSync(a, link, 'junction')
    const viaLink = join(link, 'r.sqlite')
    await pick(viaLink)
    expect(await inspect(viaLink)).toBe('OK')
    // Se lee la ruta real validada, no la que mandó la interfaz.
    expect((await app.services.backups.inspect(app.superadminId, { filePath: viaLink })).filePath).toBe(realPath(join(a, 'r.sqlite')))
    rmSync(link, { recursive: false, force: true })
    symlinkSync(b, link, 'junction')
    expect(await inspect(viaLink)).toBe('FORBIDDEN')
    expect(realPath(viaLink)).toBe(realPath(join(b, 'r.sqlite')))
  })

  it('solo se recuerdan los últimos 20 archivos elegidos por usuario', async () => {
    const files: string[] = []
    for (let i = 0; i < 21; i++) {
      const f = join(dir, 'usb', `c${i}.sqlite`)
      copyFileSync(external, f)
      files.push(f)
      await pick(f)
    }
    expect(await inspect(files[0]!)).toBe('FORBIDDEN')
    expect(await inspect(files[1]!)).toBe('OK')
    expect(await inspect(files[20]!)).toBe('OK')
    // Volver a elegir uno lo hace reciente otra vez: sobrevive a 19 archivos nuevos; el siguiente más
    // antiguo (c2) sale de la lista.
    await pick(files[1]!)
    for (let i = 0; i < 19; i++) {
      const f = join(dir, 'usb', `n${i}.sqlite`)
      copyFileSync(external, f)
      await pick(f)
    }
    expect(await inspect(files[1]!)).toBe('OK')
    expect(await inspect(files[2]!)).toBe('FORBIDDEN')
  })

  it('canal IPC: pickFile aprueba lo que devuelve el diálogo de Main; otra ruta se rechaza', async () => {
    const logger: Logger = { info: () => {}, error: () => {} }
    const deps: IpcDeps = {
      services: app.services,
      session: new SessionManager(new FixedClock('2026-12-09T18:00:00.000Z'), () => 30),
      logger,
      system: { pickBackupFile: async () => external, restartAfterRestore: () => {} }
    }
    const invoke = createInvoker(deps)
    const handlers = new Map(allHandlers(deps).map((d) => [d.channel, invoke(d)]))
    const call = async (channel: string, input?: unknown) => (await handlers.get(channel)!(input)) as Result<unknown>
    await call(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    const other = join(dir, 'usb', 'otra.sqlite')
    copyFileSync(external, other)
    expect(await call(IPC.backups.inspect, { filePath: external })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(await call(IPC.backups.pickFile)).toMatchObject({ ok: true, data: external })
    expect(await call(IPC.backups.inspect, { filePath: external })).toMatchObject({ ok: true })
    expect(await call(IPC.backups.inspect, { filePath: other })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(await call(IPC.backups.restore, { filePath: other, confirmation: 'RESTAURAR' })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(app.handle.sqlite.open).toBe(true)
    // Al cerrar sesión se olvidan las aprobaciones.
    await call(IPC.auth.logout)
    await call(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })
    expect(await call(IPC.backups.inspect, { filePath: external })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
  })
})

describe('SEC-S3-001: la base en uso se reconoce aunque se llegue por una junction', () => {
  let root: string
  let app: FileApp
  beforeEach(async () => {
    root = makeTempDir('pos-sec-junction-')
    mkdirSync(join(root, 'real'))
    // Como un perfil o AppData movido a otra unidad mediante una junction.
    symlinkSync(join(root, 'real'), join(root, 'enlace'), 'junction')
    app = await createFileApp(join(root, 'enlace'))
  })
  afterEach(() => {
    if (app.handle.sqlite.open) app.handle.close()
    removeTempDir(root)
  })

  it('elegida por su ruta real, la base activa no es restaurable', async () => {
    const realDb = join(root, 'real', 'pos_database.sqlite')
    expect(realPath(app.dbFile)).toBe(realPath(realDb))
    for (const candidate of [app.dbFile, realDb]) {
      await app.services.backups.pickExternalFile(app.superadminId, async () => candidate)
      const insp = await app.services.backups.inspect(app.superadminId, { filePath: candidate })
      expect(insp.restorable).toBe(false)
      expect(insp.problems.join(' ')).toMatch(/en uso/)
      expect(await codeOf(() => app.services.backups.restore(app.superadminId, { filePath: candidate, confirmation: 'RESTAURAR' }))).toBe('CONFLICT')
    }
    expect(app.handle.sqlite.open).toBe(true)
  })
})

describe('SEC-S3-001: las aprobaciones terminan con la sesión', () => {
  let dir: string
  let app: FileApp
  beforeEach(async () => {
    dir = makeTempDir('pos-sec-session-')
    app = await createFileApp(dir)
  })
  afterEach(() => {
    if (app.handle.sqlite.open) app.handle.close()
    removeTempDir(dir)
  })

  it('SessionManager avisa al cerrar, al expirar y al reemplazar la sesión; no avisa sin sesión', () => {
    const clock = new FixedClock('2026-12-09T18:00:00.000Z')
    const session = new SessionManager(clock, () => 30)
    const ended: number[] = []
    session.onEnd((id) => ended.push(id))
    expect(session.end()).toBeNull()
    session.start(1)
    session.start(1)
    session.start(2)
    expect(session.end()).toBe(2)
    expect(ended).toEqual([1, 1, 2])
  })

  it('por inactividad: al volver a entrar el archivo elegido ya no está aprobado', async () => {
    const b = await app.services.backups.createManual(app.adminId)
    const external = join(dir, 'copia.sqlite')
    copyFileSync(b.filePath, external)
    const clock = new FixedClock('2026-12-09T18:00:00.000Z')
    const deps: IpcDeps = {
      services: app.services,
      session: new SessionManager(clock, () => 30),
      logger: { info: () => {}, error: () => {} },
      system: { pickBackupFile: async () => external, restartAfterRestore: () => {} }
    }
    const invoke = createInvoker(deps)
    const handlers = new Map(allHandlers(deps).map((d) => [d.channel, invoke(d)]))
    const call = async (channel: string, input?: unknown) => (await handlers.get(channel)!(input)) as Result<unknown>
    const login = () => call(IPC.auth.login, { username: SUPERADMIN.username, password: SUPERADMIN.password })

    // Inactividad detectada por cualquier canal.
    await login()
    await call(IPC.backups.pickFile)
    expect(await call(IPC.backups.inspect, { filePath: external })).toMatchObject({ ok: true })
    clock.advanceMinutes(31)
    expect(await call(IPC.backups.inspect, { filePath: external })).toMatchObject({ ok: false, code: 'SESSION_EXPIRED' })
    await login()
    expect(await call(IPC.backups.inspect, { filePath: external })).toMatchObject({ ok: false, code: 'FORBIDDEN' })

    // Inactividad detectada por la consulta de sesión de la interfaz.
    await call(IPC.backups.pickFile)
    clock.advanceMinutes(31)
    expect(await call(IPC.auth.session)).toMatchObject({ ok: true, data: null })
    await login()
    expect(await call(IPC.backups.inspect, { filePath: external })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
  })
})

describe('PKG-001', () => {
  it('package.json declara author (electron-builder lo usa en el instalador)', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8')) as { author?: unknown }
    expect(typeof pkg.author).toBe('string')
    expect((pkg.author as string).trim()).not.toBe('')
  })
})

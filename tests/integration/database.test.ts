import { afterEach, describe, expect, it } from 'vitest'
import { checkIntegrity } from '../../electron/database/connection'
import { seedDatabase } from '../../electron/database/seed'
import { ALL_PERMISSION_KEYS } from '@shared/permissions'
import { createTestApp, createTestDb, type TestApp } from '../helpers/test-app'

const count = (app: { handle: { sqlite: import('better-sqlite3').Database } }, table: string) =>
  (app.handle.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n

describe('migraciones y semilla', () => {
  let app: ReturnType<typeof createTestDb>
  afterEach(() => app.handle.close())

  it('crea las 24 tablas de negocio, el índice FTS5 y la tabla de migraciones', () => {
    app = createTestDb()
    const tables = (
      app.handle.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'products_fts_%'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name)
    for (const t of [
      'roles', 'permissions', 'role_permissions', 'users', 'categories', 'units', 'products', 'products_fts',
      'product_barcodes', 'inventory_batches', 'inventory_movements', 'stock_receipts', 'stock_receipt_items',
      'sales', 'sale_details', 'sale_detail_batches', 'payments', 'refunds', 'refund_items', 'cash_registers',
      'cash_movements', 'audit_logs', 'app_settings', 'sequences', 'backups', '__drizzle_migrations'
    ]) {
      expect(tables).toContain(t)
    }
  })

  it('RN-003: la semilla es solo técnica, sin usuarios, productos, precios ni inventario', () => {
    app = createTestDb()
    expect(count(app, 'roles')).toBe(3)
    expect(count(app, 'permissions')).toBe(ALL_PERMISSION_KEYS.length)
    expect(count(app, 'units')).toBe(3)
    for (const t of ['users', 'products', 'inventory_batches', 'sales', 'categories', 'audit_logs']) expect(count(app, t)).toBe(0)
    const units = app.handle.sqlite.prepare('SELECT code, base_unit, factor FROM units ORDER BY id').all()
    expect(units).toEqual([
      { code: 'pza', base_unit: 'piece', factor: 1 },
      { code: 'kg', base_unit: 'g', factor: 1000 },
      { code: 'l', base_unit: 'ml', factor: 1000 }
    ])
    expect(app.handle.sqlite.prepare("SELECT last_value FROM sequences WHERE name = 'sale'").get()).toEqual({ last_value: 0 })
  })

  it('la semilla es idempotente y no restaura permisos que el Superadmin quitó', () => {
    app = createTestDb()
    const before = count(app, 'role_permissions')
    app.handle.sqlite
      .prepare(
        "DELETE FROM role_permissions WHERE role_id = (SELECT id FROM roles WHERE key = 'seller') AND permission_id = (SELECT id FROM permissions WHERE key = 'reports.own')"
      )
      .run()
    seedDatabase(app.handle, new Date().toISOString())
    expect(count(app, 'role_permissions')).toBe(before - 1)
    expect(count(app, 'roles')).toBe(3)
    expect(count(app, 'units')).toBe(3)
  })

  it('PRAGMAs: llaves foráneas activas e integridad correcta (RNF-004)', () => {
    app = createTestDb()
    expect(app.handle.sqlite.pragma('foreign_keys', { simple: true })).toBe(1)
    expect(checkIntegrity(app.handle.sqlite)).toEqual({ ok: true, integrity: ['ok'], foreignKeyViolations: 0 })
  })
})

describe('restricciones de la base', () => {
  let app: TestApp
  afterEach(() => app.close())

  it('RN-024: la auditoría no se puede editar ni borrar, ni con SQL directo', async () => {
    app = await createTestApp()
    const sqlite = app.handle.sqlite
    expect(count(app, 'audit_logs')).toBeGreaterThan(0)
    expect(() => sqlite.prepare("UPDATE audit_logs SET action = 'x'").run()).toThrow(/solo insercion/)
    expect(() => sqlite.prepare('DELETE FROM audit_logs').run()).toThrow(/solo insercion/)
  })

  it('RN-013: solo puede haber una sesión de caja abierta', async () => {
    app = await createTestApp()
    const insert = app.handle.sqlite.prepare(
      "INSERT INTO cash_registers (status, opened_by, opened_at, opening_amount) VALUES ('open', ?, '2026-12-09T00:00:00Z', 0)"
    )
    insert.run(app.superadminId)
    expect(() => insert.run(app.superadminId)).toThrow(/UNIQUE/)
  })

  it('RN-006: ningún lote puede quedar negativo ni superar lo recibido', async () => {
    app = await createTestApp()
    const sqlite = app.handle.sqlite
    sqlite.prepare("INSERT INTO products (internal_code, name, unit_id, sale_price, created_at, updated_at) VALUES ('X1', 'Prueba', 1, 100, 'a', 'a')").run()
    const insert = sqlite.prepare(
      "INSERT INTO inventory_batches (product_id, qty_received, qty_available, unit_cost, received_at) VALUES (1, 10, ?, 0, 'a')"
    )
    expect(() => insert.run(-1)).toThrow(/CHECK/)
    expect(() => insert.run(11)).toThrow(/CHECK/)
    expect(() => insert.run(10)).not.toThrow()
  })

  it('RN-016: un ajuste o merma sin motivo es rechazado por la base', async () => {
    app = await createTestApp()
    const sqlite = app.handle.sqlite
    sqlite.prepare("INSERT INTO products (internal_code, name, unit_id, sale_price, created_at, updated_at) VALUES ('X1', 'Prueba', 1, 100, 'a', 'a')").run()
    const insert = sqlite.prepare(
      "INSERT INTO inventory_movements (product_id, type, qty_delta, reason, user_id, created_at) VALUES (1, ?, -1, ?, ?, 'a')"
    )
    expect(() => insert.run('waste', '   ', app.superadminId)).toThrow(/CHECK/)
    expect(() => insert.run('adjust_out', null, app.superadminId)).toThrow(/CHECK/)
    expect(() => insert.run('waste', 'Producto roto', app.superadminId)).not.toThrow()
  })

  it('la venta exige total = subtotal - descuento', async () => {
    app = await createTestApp()
    const sqlite = app.handle.sqlite
    sqlite
      .prepare("INSERT INTO cash_registers (status, opened_by, opened_at, opening_amount) VALUES ('open', ?, 'a', 0)")
      .run(app.superadminId)
    const insert = sqlite.prepare(
      "INSERT INTO sales (cash_register_id, user_id, status, subtotal, discount_total, total, created_at) VALUES (1, ?, 'held', 1000, 100, ?, 'a')"
    )
    expect(() => insert.run(app.superadminId, 1000)).toThrow(/CHECK/)
    expect(() => insert.run(app.superadminId, 900)).not.toThrow()
  })

  it('los CHECK no dejan pasar NULL donde se exige un valor (corrección al SQL de la especificación)', async () => {
    app = await createTestApp()
    const sqlite = app.handle.sqlite
    const u = app.superadminId
    sqlite.prepare("INSERT INTO cash_registers (status, opened_by, opened_at, opening_amount) VALUES ('open', ?, 'a', 0)").run(u)
    sqlite
      .prepare("INSERT INTO sales (cash_register_id, user_id, status, subtotal, total, created_at) VALUES (1, ?, 'held', 1000, 1000, 'a')")
      .run(u)
    const pay = sqlite.prepare(
      'INSERT INTO payments (sale_id, method, amount, received_amount, change_amount, bank_reference, status, registered_by, created_at) VALUES (1, ?, 1000, ?, ?, ?, ?, ?, \'a\')'
    )
    // Transferencia sin referencia.
    expect(() => pay.run('transfer', null, null, null, 'pending', u)).toThrow(/CHECK/)
    // Efectivo sin importe recibido o sin cambio.
    expect(() => pay.run('cash', null, null, null, 'confirmed', u)).toThrow(/CHECK/)
    // Efectivo cuyo recibido - cambio no iguala lo cobrado.
    expect(() => pay.run('cash', 2000, 500, null, 'confirmed', u)).toThrow(/CHECK/)
    expect(() => pay.run('cash', 2000, 1000, null, 'confirmed', u)).not.toThrow()
    expect(() => pay.run('transfer', null, null, 'SPEI 123', 'pending', u)).not.toThrow()
    // Corte con diferencia y sin observación.
    expect(() => sqlite.prepare("UPDATE cash_registers SET difference = -50, closing_notes = NULL WHERE id = 1").run()).toThrow(/CHECK/)
    expect(() => sqlite.prepare("UPDATE cash_registers SET difference = -50, closing_notes = 'Faltante' WHERE id = 1").run()).not.toThrow()
  })

  it('el usuario y la categoría no distinguen mayúsculas (COLLATE NOCASE)', async () => {
    app = await createTestApp()
    const sqlite = app.handle.sqlite
    expect(() =>
      sqlite
        .prepare("INSERT INTO users (username, full_name, password_hash, role_id, created_at, updated_at) VALUES ('DUENO', 'x', 'x', 1, 'a', 'a')")
        .run()
    ).toThrow(/UNIQUE/)
    sqlite.prepare("INSERT INTO categories (name) VALUES ('Lácteos')").run()
    expect(() => sqlite.prepare("INSERT INTO categories (name) VALUES ('LÁCTEOS')").run()).not.toThrow() // NOCASE solo cubre ASCII
    expect(() => sqlite.prepare("INSERT INTO categories (name) VALUES ('lácteos')").run()).toThrow(/UNIQUE/)
  })
})

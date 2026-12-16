import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, runMigrations, schemaVersion } from '../../electron/database/connection'
import { seedDatabase } from '../../electron/database/seed'
import { MIGRATIONS } from '../helpers/test-app'
import { makeTempDir, removeTempDir } from '../helpers/temp-dir'

/** Bloque 4A: la imagen llega como migración nueva; las históricas no se tocan. */

const sha = (file: string) => createHash('sha256').update(readFileSync(join(MIGRATIONS, file), 'utf8').replace(/\r\n/g, '\n')).digest('hex')
const journal = () =>
  JSON.parse(readFileSync(join(MIGRATIONS, 'meta/_journal.json'), 'utf8')) as { entries: Array<{ idx: number; when: number; tag: string }> }

let dir: string
beforeEach(() => {
  dir = makeTempDir('pos-mig-')
})
afterEach(() => removeTempDir(dir))

describe('migraciones', () => {
  it('0000 y 0001 (SQL, snapshots y diario) siguen idénticas', () => {
    expect(sha('0000_init.sql')).toBe('d1cfb4db5819a97c377c305e0eb962080e4212530660b861abd83f0b4d5c1a10')
    expect(sha('0001_fts_audit_triggers.sql')).toBe('f593970abc02bca48e7b9d53a6f992b2f76b4422e68ef79bfab606c10b6a4bf5')
    expect(sha('meta/0000_snapshot.json')).toBe('98b1cd71e0830494a5eb2f4687b2466fd198f74f9865b7412396ae7ecfd3e955')
    expect(sha('meta/0001_snapshot.json')).toBe('6319c2f368aed15a623a08765d6b9dd7486800ca7f0fad963db7d9ca5727177a')
    const entries = journal().entries
    expect(entries.slice(0, 2)).toEqual([
      { idx: 0, version: '6', when: 1796853665732, tag: '0000_init', breakpoints: true },
      { idx: 1, version: '6', when: 1796853667056, tag: '0001_fts_audit_triggers', breakpoints: true }
    ])
    expect(entries[2]).toMatchObject({ idx: 2, tag: '0002_product_image' })
    expect(entries[2]!.when).toBeGreaterThan(entries[1]!.when)
  })

  it('una base anterior a 4A se actualiza sin perder datos y con image_path nulo', () => {
    // Copia de las migraciones sin la 0002: simula una instalación de la versión anterior.
    const old = join(dir, 'migraciones-previas')
    mkdirSync(join(old, 'meta'), { recursive: true })
    for (const f of ['0000_init.sql', '0001_fts_audit_triggers.sql', 'meta/0000_snapshot.json', 'meta/0001_snapshot.json']) {
      copyFileSync(join(MIGRATIONS, f), join(old, f))
    }
    const j = journal()
    writeFileSync(join(old, 'meta/_journal.json'), JSON.stringify({ ...j, entries: j.entries.slice(0, 2) }))

    const file = join(dir, 'pos.sqlite')
    const h = openDatabase(file)
    try {
      runMigrations(h, old)
      seedDatabase(h, '2026-12-09T18:00:00.000Z')
      const versionBefore = schemaVersion(h.sqlite)
      const unit = (h.sqlite.prepare("SELECT id FROM units WHERE code = 'pza'").get() as { id: number }).id
      h.sqlite
        .prepare(
          `INSERT INTO products (internal_code, name, unit_id, sale_price, purchase_price_ref, min_stock, is_perishable, is_active, created_at, updated_at)
           VALUES ('P-000001', 'Jabón', ?, 2500, 1500, 3, 0, 1, '2026-12-09T18:00:00.000Z', '2026-12-09T18:00:00.000Z')`
        )
        .run(unit)
      expect(h.sqlite.prepare("SELECT count(*) AS n FROM pragma_table_info('products') WHERE name = 'image_path'").get()).toEqual({ n: 0 })

      runMigrations(h, MIGRATIONS)
      expect(schemaVersion(h.sqlite)).not.toBe(versionBefore)
      // Bloque 4C: la versión es la de la última migración del diario (ya no necesariamente la 0002).
      expect(schemaVersion(h.sqlite)).toBe(String(journal().entries.at(-1)!.when))
      expect(h.sqlite.prepare("SELECT name, sale_price AS price, image_path AS image FROM products").all()).toEqual([
        { name: 'Jabón', price: 2500, image: null }
      ])
      // La búsqueda FTS sigue funcionando sobre la tabla alterada.
      expect(h.sqlite.prepare("SELECT count(*) AS n FROM products_fts WHERE products_fts MATCH 'jabon'").get()).toEqual({ n: 1 })
      expect(h.sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
      expect(h.sqlite.pragma('foreign_key_check')).toEqual([])
    } finally {
      h.close()
    }
  })

  it('Bloque 4C: 0002 sigue idéntica y una base 4A con respaldos y usuarios pasa a 0003 sin perder filas', () => {
    expect(sha('0002_product_image.sql')).toBe('6eb52459fc7c9274ebaf6d26b87584c907bb6cd4e4303f4a755e2644865f8ea7')
    expect(sha('meta/0002_snapshot.json')).toBe('2ee171ae0ea65d18c2b968aa180706ffcb3422f60e18bbad4ab021680583f107')
    const j = journal()
    expect(j.entries.slice(0, 3).map((e) => e.tag)).toEqual(['0000_init', '0001_fts_audit_triggers', '0002_product_image'])
    expect(j.entries[3]).toMatchObject({ idx: 3, tag: '0003_cloud_license' })
    expect(j.entries[3]!.when).toBeGreaterThan(j.entries[2]!.when)

    const old = join(dir, 'migraciones-4a')
    mkdirSync(join(old, 'meta'), { recursive: true })
    for (const f of ['0000_init.sql', '0001_fts_audit_triggers.sql', '0002_product_image.sql', 'meta/0000_snapshot.json', 'meta/0001_snapshot.json', 'meta/0002_snapshot.json']) {
      copyFileSync(join(MIGRATIONS, f), join(old, f))
    }
    writeFileSync(join(old, 'meta/_journal.json'), JSON.stringify({ ...j, entries: j.entries.slice(0, 3) }))

    const h = openDatabase(join(dir, 'pos-4a.sqlite'))
    try {
      runMigrations(h, old)
      seedDatabase(h, '2026-12-09T18:00:00.000Z')
      h.sqlite
        .prepare(
          `INSERT INTO users (username, full_name, password_hash, role_id, is_active, must_change_password, failed_attempts, created_at, updated_at)
           SELECT 'dueno', 'Dueño', 'x', id, 1, 0, 0, '2026-12-09T18:00:00.000Z', '2026-12-09T18:00:00.000Z' FROM roles WHERE key = 'superadmin'`
        )
        .run()
      const userId = (h.sqlite.prepare("SELECT id FROM users WHERE username = 'dueno'").get() as { id: number }).id
      const insert = h.sqlite.prepare(
        `INSERT INTO backups (file_path, trigger, size_bytes, sha256, schema_version, integrity_ok, user_id, created_at) VALUES (?, ?, ?, ?, '1', 1, ?, ?)`
      )
      const rows = [
        ['C:\\r\\a.sqlite', 'manual', 100, 'a'.repeat(64), userId, '2026-12-09T18:00:00.000Z'],
        ['C:\\r\\b.sqlite', 'on_exit', 200, 'b'.repeat(64), null, '2026-12-10T18:00:00.000Z'],
        ['C:\\r\\c.sqlite', 'pre_restore', 300, 'c'.repeat(64), userId, '2026-12-11T18:00:00.000Z']
      ] as const
      for (const r of rows) insert.run(...r)
      // Antes de 0003 el disparador «cash_close» no existe.
      expect(() => insert.run('x', 'cash_close', 1, 'd'.repeat(64), null, '2026-12-12T18:00:00.000Z')).toThrow(/CHECK/)

      runMigrations(h, MIGRATIONS)
      expect(schemaVersion(h.sqlite)).toBe(String(j.entries[3]!.when))
      expect(
        h.sqlite
          .prepare('SELECT id, file_path AS f, trigger AS t, size_bytes AS s, sha256 AS h, user_id AS u, created_at AS c, cloud_status AS cs, cloud_error AS ce FROM backups ORDER BY id')
          .all()
      ).toEqual(rows.map((r, i) => ({ id: i + 1, f: r[0], t: r[1], s: r[2], h: r[3], u: r[4], c: r[5], cs: null, ce: null })))
      // Después: «cash_close» y los estados de la nube válidos; cualquier otro valor se rechaza.
      insert.run('x', 'cash_close', 1, 'd'.repeat(64), null, '2026-12-12T18:00:00.000Z')
      h.sqlite.prepare("UPDATE backups SET cloud_status = 'uploaded' WHERE id = 4").run()
      expect(() => h.sqlite.prepare("UPDATE backups SET cloud_status = 'subido' WHERE id = 4").run()).toThrow(/CHECK/)
      expect(() => insert.run('y', 'otro', 1, 'e'.repeat(64), null, '2026-12-12T18:00:00.000Z')).toThrow(/CHECK/)
      // license_state es de una sola fila.
      h.sqlite
        .prepare("INSERT INTO license_state (id, trial_started_at, trial_machine_id, last_seen_at, updated_at) VALUES (1, 'a', 'b', 'c', 'd')")
        .run()
      expect(() =>
        h.sqlite.prepare("INSERT INTO license_state (id, trial_started_at, trial_machine_id, last_seen_at, updated_at) VALUES (2, 'a', 'b', 'c', 'd')").run()
      ).toThrow(/CHECK/)
      expect(h.sqlite.prepare('SELECT rollback_ms AS r, activity_floor_audit_id AS a, activity_floor_sale_id AS s FROM license_state').get()).toEqual({ r: 0, a: 0, s: 0 })
      expect(h.sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
      expect(h.sqlite.pragma('foreign_key_check')).toEqual([])
    } finally {
      h.close()
    }
  })
})

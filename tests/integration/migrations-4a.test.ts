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
})

import { existsSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bootstrap, type BootstrapSteps } from '../../electron/bootstrap'
import { closeSqlite, openDatabase, runMigrations, type DatabaseHandle } from '../../electron/database/connection'
import { seedDatabase } from '../../electron/database/seed'
import { MIGRATIONS } from '../helpers/test-app'
import { makeTempDir, openFilesUnder, removeTempDir, withFsRetries } from '../helpers/temp-dir'

let dir: string
beforeEach(() => {
  dir = makeTempDir('pos-conn-')
})
afterEach(() => {
  vi.restoreAllMocks()
  removeTempDir(dir)
})

function junkFile(name = 'basura.sqlite'): string {
  const file = join(dir, name)
  writeFileSync(file, Buffer.alloc(8192, 0x41))
  return file
}

const walSize = (file: string) => (existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0)

describe('BE-006: openDatabase no deja descriptores huérfanos', () => {
  it('con un archivo que no es SQLite lanza y cierra el descriptor que abrió', () => {
    const file = junkFile()
    const close = vi.spyOn(Database.prototype, 'close')
    expect(() => openDatabase(file)).toThrow(/not a database/i)
    // Se cerró exactamente la conexión que se abrió, y quedó cerrada.
    expect(close).toHaveBeenCalledTimes(1)
    expect((close.mock.contexts[0] as Database.Database).open).toBe(false)
    expect(openFilesUnder(dir)).toEqual([])
    // El archivo se puede mover y borrar de inmediato (en Windows esto daría EPERM con un
    // descriptor abierto): es lo que necesita una restauración de respaldo.
    withFsRetries(() => renameSync(file, `${file}.danado`))
    withFsRetries(() => unlinkSync(`${file}.danado`))
  })

  it('si falla un PRAGMA posterior (no el primero) también cierra', () => {
    const file = join(dir, 'pos.sqlite')
    const real = Database.prototype.pragma
    vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (this: Database.Database, source: string, options?: Database.PragmaOptions) {
      if (source.startsWith('busy_timeout')) throw new Error('disk I/O error')
      return real.call(this, source, options)
    })
    expect(() => openDatabase(file)).toThrow('disk I/O error')
    expect(openFilesUnder(dir)).toEqual([])
  })

  it('una base sana queda abierta y lista (la corrección no cierra de más)', () => {
    const h = openDatabase(join(dir, 'pos.sqlite'))
    expect(h.sqlite.open).toBe(true)
    expect(h.sqlite.pragma('journal_mode', { simple: true })).toBe('wal')
    expect(h.sqlite.pragma('foreign_keys', { simple: true })).toBe(1)
    expect(h.sqlite.pragma('busy_timeout', { simple: true })).toBe(5000)
    h.close()
    expect(h.sqlite.open).toBe(false)
  })
})

describe('DB-002: close() vuelca el WAL antes de cerrar', () => {
  it('trunca el WAL aunque otra conexión siga abierta (sin checkpoint quedaría con datos)', () => {
    const file = join(dir, 'pos.sqlite')
    const writer = openDatabase(file)
    // Un lector abierto (y que ya leyó) evita el checkpoint automático que SQLite hace al cerrar la
    // última conexión; así solo el wal_checkpoint(TRUNCATE) explícito puede dejar el WAL en cero.
    const reader = new Database(file)
    try {
      writer.sqlite.exec('CREATE TABLE t (v TEXT)')
      const insert = writer.sqlite.prepare('INSERT INTO t VALUES (?)')
      for (let i = 0; i < 200; i++) insert.run(`fila ${i}`)
      expect(walSize(file)).toBeGreaterThan(0)
      expect(reader.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 200 })

      writer.close()
      expect(writer.sqlite.open).toBe(false)
      expect(walSize(file)).toBe(0)
      // Los datos están en el archivo principal y siguen visibles.
      expect(reader.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 200 })
    } finally {
      // Aunque falle una aserción, ambas conexiones se cierran antes del afterEach (removeTempDir).
      reader.close()
      writer.close()
    }
  })

  it('cerrar dos veces es inocuo', () => {
    const h = openDatabase(join(dir, 'pos.sqlite'))
    h.close()
    expect(() => h.close()).not.toThrow()
    expect(h.sqlite.open).toBe(false)
  })

  it('con una conexión de solo lectura cierra sin lanzar', () => {
    const file = join(dir, 'pos.sqlite')
    const h = openDatabase(file)
    h.sqlite.exec('CREATE TABLE t (v TEXT)')
    h.close()
    const ro = new Database(file, { readonly: true })
    expect(() => closeSqlite(ro)).not.toThrow()
    expect(ro.open).toBe(false)
  })

  it('si el checkpoint falla (base dañada u ocupada) igual cierra', () => {
    const h = openDatabase(join(dir, 'pos.sqlite'))
    const pragma = vi.spyOn(h.sqlite, 'pragma').mockImplementation(() => {
      throw new Error('database disk image is malformed')
    })
    expect(() => h.close()).not.toThrow()
    expect(pragma).toHaveBeenCalledWith('wal_checkpoint(TRUNCATE)')
    expect(h.sqlite.open).toBe(false)
    expect(openFilesUnder(dir)).toEqual([])
  })

  it('con la base ya cerrada no intenta el checkpoint', () => {
    const h = openDatabase(join(dir, 'pos.sqlite'))
    h.sqlite.close()
    const pragma = vi.spyOn(h.sqlite, 'pragma')
    expect(() => h.close()).not.toThrow()
    expect(pragma).not.toHaveBeenCalled()
  })
})

describe('BE-006: rutas de error de bootstrap', () => {
  function healthyFile(): string {
    const file = join(dir, 'pos.sqlite')
    const h = openDatabase(file)
    runMigrations(h, MIGRATIONS)
    seedDatabase(h, '2026-12-09T18:00:00.000Z')
    h.close()
    return file
  }

  function steps(file: string, overrides: Partial<BootstrapSteps> = {}) {
    const opened: DatabaseHandle[] = []
    const s: BootstrapSteps = {
      open: () => {
        const h = openDatabase(file)
        opened.push(h)
        return h
      },
      migrate: (h) => runMigrations(h, MIGRATIONS),
      seed: () => {},
      launch: () => {},
      abort: () => {},
      logger: { info: () => {}, error: () => {} },
      ...overrides
    }
    return { s, opened }
  }

  it('si el logger lanza tras la verificación, la base se cierra y el error se propaga', () => {
    const { s, opened } = steps(healthyFile(), {
      logger: {
        info: () => {
          throw new Error('bitácora sin espacio')
        },
        error: () => {}
      }
    })
    expect(() => bootstrap(s)).toThrow('bitácora sin espacio')
    expect(opened[0]!.sqlite.open).toBe(false)
    expect(openFilesUnder(dir)).toEqual([])
  })

  it('si migrar falla, la base se cierra y el error se propaga', () => {
    const { s, opened } = steps(healthyFile(), {
      migrate: () => {
        throw new Error('migración rota')
      }
    })
    expect(() => bootstrap(s)).toThrow('migración rota')
    expect(opened[0]!.sqlite.open).toBe(false)
  })

  it('si abort lanza (diálogo falló), la base ya estaba cerrada', () => {
    const file = junkFile('pos.sqlite')
    const { s } = steps(file, {
      abort: () => {
        throw new Error('sin diálogo')
      }
    })
    expect(() => bootstrap(s)).toThrow('sin diálogo')
    expect(openFilesUnder(dir)).toEqual([])
  })

  it('si cerrar falla durante un error, se registra y se propaga el error original', () => {
    const logged: string[] = []
    const { s, opened } = steps(healthyFile(), {
      launch: (h) => {
        vi.spyOn(h, 'close').mockImplementationOnce(() => {
          throw new Error('busy')
        })
        throw new Error('fallo al registrar IPC')
      },
      logger: { info: () => {}, error: (m) => logged.push(m) }
    })
    expect(() => bootstrap(s)).toThrow('fallo al registrar IPC')
    expect(logged).toEqual(['No se pudo cerrar la base de datos durante el arranque'])
    opened[0]!.close()
    expect(openFilesUnder(dir)).toEqual([])
  })

  it('verificación de llaves tras migrar: la base queda cerrada antes de abort', () => {
    let openAtAbort: string[] | null = null
    const { s, opened } = steps(healthyFile(), {
      migrate: (h) => {
        h.sqlite.pragma('foreign_keys = OFF')
        h.sqlite
          .prepare(
            `INSERT INTO inventory_batches (product_id, lot_number, qty_received, qty_available, unit_cost, received_at, expires_at, status)
             VALUES (777, 'X', 1, 1, 1, '2026-12-09T00:00:00.000Z', NULL, 'active')`
          )
          .run()
      },
      abort: () => {
        openAtAbort = openFilesUnder(dir)
      }
    })
    expect(bootstrap(s)).toBeNull()
    expect(openAtAbort).toEqual([])
    expect(opened[0]!.sqlite.open).toBe(false)
  })
})

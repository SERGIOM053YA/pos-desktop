import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bootstrap, type BootstrapSteps } from '../../electron/bootstrap'
import { openDatabase, runMigrations, schemaVersion, type DatabaseHandle, type IntegrityReport } from '../../electron/database/connection'
import { seedDatabase } from '../../electron/database/seed'
import { verifyStartupIntegrity } from '../../electron/database/startup'
import { sqliteConstraint } from '../../electron/services/errors'
import { MIGRATIONS } from '../helpers/test-app'
import { makeTempDir, openFilesUnder, removeTempDir } from '../helpers/temp-dir'

let dir: string
beforeEach(() => {
  dir = makeTempDir('pos-startup-')
})
// TEST-003: falla si alguna prueba dejó un descriptor de SQLite abierto (EPERM en Windows).
afterEach(() => removeTempDir(dir))

/** Base real en archivo, migrada y sembrada. */
function healthyFile(name = 'pos.sqlite'): string {
  const file = join(dir, name)
  const h = openDatabase(file)
  runMigrations(h, MIGRATIONS)
  seedDatabase(h, '2026-12-09T18:00:00.000Z')
  h.close()
  return file
}

/** Base con una llave foránea rota (lote de un producto que no existe). */
function fkBrokenFile(): string {
  const file = healthyFile()
  const h = openDatabase(file)
  h.sqlite.pragma('foreign_keys = OFF')
  h.sqlite
    .prepare(
      `INSERT INTO inventory_batches (product_id, lot_number, qty_received, qty_available, unit_cost, received_at, expires_at, status)
       VALUES (999, 'X', 1, 1, 1, '2026-12-09T00:00:00.000Z', NULL, 'active')`
    )
    .run()
  h.close()
  return file
}

function fakeSteps(file: string) {
  const calls: string[] = []
  const opened: DatabaseHandle[] = []
  const steps: BootstrapSteps = {
    open: () => {
      const h = openDatabase(file)
      opened.push(h)
      return h
    },
    migrate: (h) => {
      calls.push('migrate')
      runMigrations(h, MIGRATIONS)
    },
    seed: (h) => {
      calls.push('seed')
      seedDatabase(h, '2026-12-09T18:00:00.000Z')
    },
    launch: () => {
      calls.push('launch')
    },
    abort: () => {
      calls.push('abort')
    },
    logger: { info: () => {}, error: () => calls.push('log.error') }
  }
  return { steps, calls, opened }
}

describe('BE-001: no se opera sobre una base dañada', () => {
  it('verifyStartupIntegrity: base sana → ok y sigue abierta', () => {
    const h = openDatabase(healthyFile())
    expect(verifyStartupIntegrity(h)).toEqual({ ok: true, integrity: ['ok'], foreignKeyViolations: 0 })
    expect(h.sqlite.open).toBe(true)
    h.close()
  })

  it('verifyStartupIntegrity: llave foránea rota → no ok y la base queda cerrada', () => {
    const h = openDatabase(fkBrokenFile())
    const r = verifyStartupIntegrity(h)
    expect(r.ok).toBe(false)
    expect(r.foreignKeyViolations).toBe(1)
    expect(h.sqlite.open).toBe(false)
  })

  it('verifyStartupIntegrity: si el PRAGMA falla (archivo dañado) se reporta como no ok', () => {
    const h = openDatabase(healthyFile())
    const fake: DatabaseHandle = {
      ...h,
      sqlite: { ...h.sqlite, pragma: () => { throw new Error('database disk image is malformed') } } as unknown as DatabaseHandle['sqlite'],
      close: () => h.close()
    }
    const r = verifyStartupIntegrity(fake)
    expect(r).toEqual({ ok: false, integrity: ['database disk image is malformed'], foreignKeyViolations: 0 })
    expect(h.sqlite.open).toBe(false)
  })

  it('bootstrap con base dañada: aborta sin migrar, sembrar ni registrar IPC/ventana', () => {
    const file = fkBrokenFile()
    const { steps, calls, opened } = fakeSteps(file)
    const before = readFileSync(file)
    expect(bootstrap(steps)).toBeNull()
    expect(calls).toEqual(['log.error', 'abort'])
    expect(opened).toHaveLength(1)
    expect(opened[0]!.sqlite.open).toBe(false)
    // No se escribió nada en el archivo dañado.
    expect(readFileSync(file).equals(before)).toBe(true)
  })

  it('bootstrap con base sana: migra, siembra y lanza en ese orden', () => {
    const { steps, calls } = fakeSteps(healthyFile())
    const h = bootstrap(steps)
    expect(calls).toEqual(['migrate', 'seed', 'launch'])
    expect(h?.sqlite.open).toBe(true)
    h?.close()
  })

  it('bootstrap: si un paso posterior falla, cierra la base y propaga el error', () => {
    const { steps } = fakeSteps(healthyFile())
    let opened: DatabaseHandle | null = null
    const open = steps.open
    steps.open = () => (opened = open())
    steps.launch = vi.fn(() => {
      throw new Error('fallo al registrar IPC')
    })
    expect(() => bootstrap(steps)).toThrow('fallo al registrar IPC')
    expect(opened!.sqlite.open).toBe(false)
  })

  it('un archivo que no es SQLite: se aborta con el aviso de integridad, sin migrar ni lanzar', () => {
    const file = join(dir, 'basura.sqlite')
    writeFileSync(file, Buffer.alloc(8192, 0x41))
    const { steps, calls } = fakeSteps(file)
    let report: IntegrityReport | null = null
    let openAtAbort: string[] | null = null
    steps.abort = (r) => {
      calls.push('abort')
      report = r
      openAtAbort = openFilesUnder(dir)
    }
    expect(bootstrap(steps)).toBeNull()
    // BE-006: cuando se avisa al usuario el archivo ya está liberado (se puede restaurar o borrar).
    expect(openAtAbort).toEqual([])
    expect(calls).toEqual(['log.error', 'abort'])
    expect(report!.ok).toBe(false)
    expect(report!.integrity[0]).toMatch(/not a database|file is not a database|malformed/i)
  })

  it('si una migración deja llaves foráneas rotas, se detecta antes de lanzar', () => {
    const { steps, calls } = fakeSteps(healthyFile())
    let closedHandle: DatabaseHandle | null = null
    steps.migrate = (h) => {
      calls.push('migrate')
      closedHandle = h
      h.sqlite.pragma('foreign_keys = OFF')
      h.sqlite
        .prepare(
          `INSERT INTO inventory_batches (product_id, lot_number, qty_received, qty_available, unit_cost, received_at, expires_at, status)
           VALUES (424242, 'X', 1, 1, 1, '2026-12-09T00:00:00.000Z', NULL, 'active')`
        )
        .run()
      h.sqlite.pragma('foreign_keys = ON')
    }
    expect(bootstrap(steps)).toBeNull()
    expect(calls).toEqual(['migrate', 'seed', 'log.error', 'abort'])
    expect(closedHandle!.sqlite.open).toBe(false)
  })

  it('si sembrar falla, cierra la base y propaga el error', () => {
    const { steps } = fakeSteps(healthyFile())
    let opened: DatabaseHandle | null = null
    const open = steps.open
    steps.open = () => (opened = open())
    steps.seed = () => {
      throw new Error('semilla rota')
    }
    expect(() => bootstrap(steps)).toThrow('semilla rota')
    expect(opened!.sqlite.open).toBe(false)
  })
})

describe('schemaVersion() (TEST-002, DB-001)', () => {
  it('devuelve la marca de la última migración aplicada', () => {
    const h = openDatabase(':memory:')
    runMigrations(h, MIGRATIONS)
    const journal = JSON.parse(readFileSync(join(MIGRATIONS, 'meta', '_journal.json'), 'utf8')) as { entries: Array<{ when: number }> }
    expect(schemaVersion(h.sqlite)).toBe(String(journal.entries.at(-1)!.when))
    h.close()
  })

  it('sin tabla de migraciones devuelve "0" en lugar de lanzar', () => {
    const h = openDatabase(':memory:')
    expect(schemaVersion(h.sqlite)).toBe('0')
    h.close()
  })
})

describe('sqliteConstraint() (TEST-002)', () => {
  it('reconoce errores reales de restricción de better-sqlite3', () => {
    const h = openDatabase(':memory:')
    h.sqlite.exec('CREATE TABLE t (code TEXT UNIQUE NOT NULL)')
    h.sqlite.prepare("INSERT INTO t VALUES ('A')").run()
    let caught: unknown
    try {
      h.sqlite.prepare("INSERT INTO t VALUES ('A')").run()
    } catch (e) {
      caught = e
    }
    expect(sqliteConstraint(caught)).toEqual({ kind: 'SQLITE_CONSTRAINT_UNIQUE', message: expect.stringContaining('UNIQUE') })
    h.close()
  })

  it('ignora errores que no son de restricción y valores que no son errores', () => {
    expect(sqliteConstraint(Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' }))).toBeNull()
    expect(sqliteConstraint(Object.assign(new Error('x'), { code: 42 }))).toBeNull()
    expect(sqliteConstraint(new Error('sin código'))).toBeNull()
    expect(sqliteConstraint(null)).toBeNull()
    expect(sqliteConstraint('SQLITE_CONSTRAINT')).toBeNull()
  })
})

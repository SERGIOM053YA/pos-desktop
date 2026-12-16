import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { removeQuietly } from '../../electron/services/cloud-backup.service'

/** BE-4C-001 y BE-4C-002: limpieza de temporales sin lanzar y SQL sin interpolación en licencias. */

const ROOT = resolve(__dirname, '../..')
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('removeQuietly (BE-4C-001)', () => {
  it('borra el archivo y no lanza si ya no existe', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pos-rmq-'))
    dirs.push(dir)
    const file = join(dir, 'x.gz.enc')
    writeFileSync(file, 'cifrado')
    removeQuietly(file)
    expect(() => readFileSync(file)).toThrow()
    expect(() => removeQuietly(file)).not.toThrow()
  })

  it('si el borrado falla (p. ej. ruta bloqueada o no borrable) no lanza', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pos-rmq-'))
    dirs.push(dir)
    // rmSync sin `recursive` sobre un directorio con contenido lanza: simula el bloqueo pasajero.
    const busy = join(dir, 'ocupado')
    mkdirSync(busy)
    writeFileSync(join(busy, 'a'), 'a')
    expect(() => rmSync(busy, { force: true })).toThrow()
    expect(() => removeQuietly(busy)).not.toThrow()
  })

  it('los finally de subida y descarga usan removeQuietly, no rmSync directo', () => {
    const src = readFileSync(join(ROOT, 'electron/services/cloud-backup.service.ts'), 'utf8')
    const finallies = src.split('} finally {').slice(1).map((s) => s.slice(0, s.indexOf('}')))
    expect(finallies.length).toBeGreaterThanOrEqual(2)
    for (const block of finallies) {
      expect(block).not.toMatch(/rmSync\(/)
      expect(block).toMatch(/removeQuietly\(/)
    }
  })
})

describe('LicenseService sin SQL interpolado (BE-4C-002)', () => {
  it('ningún prepare/scalar arma SQL con plantillas ${…}', () => {
    const src = readFileSync(join(ROOT, 'electron/services/license.service.ts'), 'utf8')
    expect(src).not.toMatch(/scalar\(`[^`]*\$\{/)
    expect(src).not.toMatch(/prepare\(`[^`]*\$\{/)
    expect(src).toMatch(/WHERE id > \?', Math\.trunc\(row\.floorAuditId\)/)
    expect(src).toMatch(/WHERE id > \?', Math\.trunc\(row\.floorSaleId\)/)
  })
})

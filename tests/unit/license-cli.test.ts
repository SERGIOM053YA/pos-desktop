import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CLOCK_RESET_MAX_MS, verifyLicense } from '../../electron/services/license-token'
import { formatMachineId } from '../../electron/services/machine-id'
import { publicKeyModule, runCli, type CliIo } from '../../tools/license-cli'
import { checkLicenseKeySource, PLACEHOLDER_KEY_FINGERPRINT } from '../../scripts/check-license-key.mjs'
import { LICENSE_PUBLIC_KEY_PEM } from '../../electron/services/license-public-key'
import { makeTempDir, removeTempDir } from '../helpers/temp-dir'

const ROOT = resolve(__dirname, '../..')
const MACHINE = formatMachineId('win:12345678-1234-4234-8234-123456789abc')

function io(now = '2026-12-16T12:00:00.000Z', keyPassphrase?: string) {
  const out: string[] = []
  const err: string[] = []
  const value: CliIo = { out: (l) => out.push(l), err: (l) => err.push(l), now: () => new Date(now), keyPassphrase }
  return { io: value, out, err }
}

let dir: string
beforeEach(() => {
  dir = makeTempDir('pos-cli-')
})
afterEach(() => removeTempDir(dir))

describe('tools/license-cli.ts', () => {
  it('keygen → issue → verify de punta a punta (owner_permanent, monthly, annual)', () => {
    const k = io()
    expect(runCli(['keygen', '--out', join(dir, 'llaves')], k.io)).toBe(0)
    const privatePem = readFileSync(join(dir, 'llaves', 'private.pem'), 'utf8')
    const publicPem = readFileSync(join(dir, 'llaves', 'public.pem'), 'utf8')
    expect(privatePem).toContain('BEGIN PRIVATE KEY')
    expect(publicPem).toContain('BEGIN PUBLIC KEY')
    if (process.platform !== 'win32') expect(statSync(join(dir, 'llaves', 'private.pem')).mode & 0o077).toBe(0)
    expect(k.out.join('\n')).toContain('export const LICENSE_PUBLIC_KEY_PEM')
    expect(k.out.join('\n')).not.toContain('PRIVATE KEY-----')

    const cases: Array<[string[], string | null]> = [
      [['--type', 'owner_permanent'], null],
      [['--type', 'monthly'], '2027-01-15T12:00:00.000Z'],
      [['--type', 'annual'], '2027-12-16T12:00:00.000Z'],
      [['--type', 'monthly', '--days', '45'], '2027-01-30T12:00:00.000Z'],
      [['--type', 'annual', '--expires', '2027-06-30'], '2027-06-30T23:59:59.000Z']
    ]
    for (const [extra, expires] of cases) {
      const i = io()
      const code = runCli(['issue', '--key', join(dir, 'llaves', 'private.pem'), '--machine', MACHINE.toLowerCase(), '--customer', 'Tienda Centro', ...extra], i.io)
      expect(code, i.err.join()).toBe(0)
      const token = i.out[0]!
      const verified = verifyLicense(token, publicPem, MACHINE)
      expect(verified).toMatchObject({ ok: true, payload: { machineId: MACHINE, customer: 'Tienda Centro', issuedAt: '2026-12-16T12:00:00.000Z', expiresAt: expires } })

      const v = io()
      expect(runCli(['verify', '--pub', join(dir, 'llaves', 'public.pem'), '--token', token, '--machine', MACHINE], v.io)).toBe(0)
      expect(v.out[0]).toBe('VÁLIDA')
      expect(JSON.parse(v.out.slice(1).join('\n'))).toMatchObject({ machineId: MACHINE, expiresAt: expires })
    }
  })

  it('verify rechaza un token alterado o de otro equipo; keygen no sobrescribe llaves', () => {
    runCli(['keygen', '--out', dir], io().io)
    const i = io()
    runCli(['issue', '--key', join(dir, 'private.pem'), '--type', 'monthly', '--machine', MACHINE, '--customer', 'X'], i.io)
    const token = i.out[0]!
    const tampered = token.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))
    const v = io()
    expect(runCli(['verify', '--pub', join(dir, 'public.pem'), '--token', tampered], v.io)).toBe(1)
    expect(v.err[0]).toContain('NO VÁLIDA')
    const other = io()
    expect(runCli(['verify', '--pub', join(dir, 'public.pem'), '--token', token, '--machine', formatMachineId('otro')], other.io)).toBe(1)
    expect(other.err[0]).toContain('machine')

    const again = io()
    expect(runCli(['keygen', '--out', dir], again.io)).toBe(2)
    expect(again.err[0]).toContain('no se sobrescribe')
  })

  it('valida argumentos: tipo, huella, fechas, combinaciones y opciones desconocidas', () => {
    runCli(['keygen', '--out', dir], io().io)
    const key = join(dir, 'private.pem')
    const bad: string[][] = [
      ['issue', '--key', key, '--type', 'trial', '--machine', MACHINE, '--customer', 'X'],
      ['issue', '--key', key, '--type', 'monthly', '--machine', 'ABC', '--customer', 'X'],
      ['issue', '--key', key, '--type', 'monthly', '--machine', MACHINE],
      ['issue', '--key', key, '--type', 'owner_permanent', '--machine', MACHINE, '--customer', 'X', '--days', '10'],
      ['issue', '--key', key, '--type', 'monthly', '--machine', MACHINE, '--customer', 'X', '--days', '10', '--expires', '2027-01-01'],
      ['issue', '--key', key, '--type', 'monthly', '--machine', MACHINE, '--customer', 'X', '--days', '0'],
      ['issue', '--key', key, '--type', 'monthly', '--machine', MACHINE, '--customer', 'X', '--expires', '2027-02-30'],
      ['issue', '--key', key, '--type', 'monthly', '--machine', MACHINE, '--customer', 'X', '--expires', '2026-01-01'],
      ['issue', '--key', key, '--type', 'monthly', '--machine', MACHINE, '--customer', 'X', '--otra', '1'],
      ['issue', '--key', key, '--type', 'monthly', '--type', 'annual'],
      ['issue', '--key'],
      ['issue', 'suelto'],
      ['desconocido'],
      []
    ]
    for (const args of bad) expect(runCli(args, io().io), args.join(' ')).toBe(2)
    // Llave que no es Ed25519 privada: error claro (código 1).
    writeFileSync(join(dir, 'mala.pem'), readFileSync(join(dir, 'public.pem')))
    const e = io()
    expect(runCli(['issue', '--key', join(dir, 'mala.pem'), '--type', 'monthly', '--machine', MACHINE, '--customer', 'X'], e.io)).toBe(1)
    expect(e.err[0]).toMatch(/^Error:/)
  })

  it('--embed escribe el módulo de llave pública que usa la aplicación', () => {
    const target = join(dir, 'license-public-key.ts')
    expect(runCli(['keygen', '--out', join(dir, 'k'), '--embed', target], io().io)).toBe(0)
    const content = readFileSync(target, 'utf8')
    expect(content).toBe(publicKeyModule(readFileSync(join(dir, 'k', 'public.pem'), 'utf8')))
    expect(content).not.toContain('PRIVATE')
  })

  it('corre como script independiente con Node (npm run license)', () => {
    const run = (args: string[]) =>
      execFileSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', join(ROOT, 'tools/license-cli.ts'), ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']
      })
    run(['keygen', '--out', join(dir, 'k')])
    const token = run(['issue', '--key', join(dir, 'k', 'private.pem'), '--type', 'annual', '--machine', MACHINE, '--customer', 'Sucursal Norte']).trim()
    expect(run(['verify', '--pub', join(dir, 'k', 'public.pem'), '--token', token])).toContain('VÁLIDA')
  })
})

describe('empaquetado: la herramienta y las llaves privadas nunca viajan en el instalador', () => {
  const walk = (d: string): string[] =>
    readdirSync(join(ROOT, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]))

  it('electron-builder.yml excluye tools/, *.pem y *.key, y solo empaqueta out/ y package.json', () => {
    const yml = readFileSync(join(ROOT, 'electron-builder.yml'), 'utf8')
    const files = yml.slice(yml.indexOf('files:'), yml.indexOf('extraResources:'))
    expect(files).toContain("- out/**")
    for (const rule of ["'!tools{,/**}'", "'!**/*.pem'", "'!**/*.key'", "'!**/license-cli*'"]) expect(files).toContain(rule)
    const extra = yml.slice(yml.indexOf('extraResources:'), yml.indexOf('asar:'))
    expect(extra).not.toMatch(/tools|\.pem/)
  })

  it('la aplicación (electron/, src/, shared/) no importa tools/ ni contiene código de firma o llaves privadas', () => {
    const sources = [...walk('electron'), ...walk('src'), ...walk('shared')].filter((f) => /\.(ts|tsx)$/.test(f))
    expect(sources.length).toBeGreaterThan(50)
    for (const file of sources) {
      const code = readFileSync(join(ROOT, file), 'utf8')
      expect(code, file).not.toMatch(/from ['"][^'"]*tools\//)
      expect(code, file).not.toMatch(/createPrivateKey|generateKeyPair|BEGIN PRIVATE KEY|\bsign\(null/)
    }
    const gitignore = readFileSync(join(ROOT, '.gitignore'), 'utf8')
    expect(gitignore).toMatch(/^\*\.pem$/m)
  })
})

describe('Ronda 2: clock_reset, llave privada con frase y guardia del instalador', () => {
  it('issue --type clock_reset emite un ajuste de 48 h (sin --days ni --expires) que verify acepta', () => {
    expect(runCli(['keygen', '--out', join(dir, 'k')], io().io)).toBe(0)
    const i = io()
    expect(runCli(['issue', '--key', join(dir, 'k', 'private.pem'), '--type', 'clock_reset', '--machine', MACHINE, '--customer', 'Tienda'], i.io), i.err.join()).toBe(0)
    const verified = verifyLicense(i.out[0]!, readFileSync(join(dir, 'k', 'public.pem'), 'utf8'), MACHINE)
    expect(verified).toMatchObject({ ok: true, payload: { type: 'clock_reset', issuedAt: '2026-12-16T12:00:00.000Z', expiresAt: '2026-12-18T12:00:00.000Z' } })
    expect(Date.parse('2026-12-18T12:00:00.000Z') - Date.parse('2026-12-16T12:00:00.000Z')).toBeLessThanOrEqual(CLOCK_RESET_MAX_MS)
    expect(i.err.join()).toContain('Ajuste de reloj')
    for (const extra of [['--days', '2'], ['--expires', '2026-12-17']]) {
      const e = io()
      expect(runCli(['issue', '--key', join(dir, 'k', 'private.pem'), '--type', 'clock_reset', '--machine', MACHINE, '--customer', 'T', ...extra], e.io)).toBe(2)
    }
  })

  it('LICENSE_KEY_PASSPHRASE cifra la llave privada; sin la frase correcta no se emite nada', () => {
    const phrase = 'frase larga del dueño 2026'
    const k = io(undefined, phrase)
    expect(runCli(['keygen', '--out', join(dir, 'cif')], k.io)).toBe(0)
    const pem = readFileSync(join(dir, 'cif', 'private.pem'), 'utf8')
    expect(pem).toContain('BEGIN ENCRYPTED PRIVATE KEY')
    expect(k.out.join('\n')).not.toContain('SIN frase')
    const args = ['issue', '--key', join(dir, 'cif', 'private.pem'), '--type', 'annual', '--machine', MACHINE, '--customer', 'T']
    const none = io()
    expect(runCli(args, none.io)).toBe(1)
    expect(none.err.join()).toContain('LICENSE_KEY_PASSPHRASE')
    const wrong = io(undefined, 'otra frase equivocada')
    expect(runCli(args, wrong.io)).toBe(1)
    expect(wrong.err.join()).toContain('no abre')
    const good = io(undefined, phrase)
    expect(runCli(args, good.io), good.err.join()).toBe(0)
    expect(verifyLicense(good.out[0]!, readFileSync(join(dir, 'cif', 'public.pem'), 'utf8'), MACHINE)).toMatchObject({ ok: true })
    // Frase demasiado corta: no se genera nada.
    expect(runCli(['keygen', '--out', join(dir, 'corta')], io(undefined, 'corta').io)).toBe(2)
    expect(readdirSync(dir)).not.toContain('corta')
    // Sin frase, keygen avisa.
    const plain = io()
    expect(runCli(['keygen', '--out', join(dir, 'plana')], plain.io)).toBe(0)
    expect(plain.out.join('\n')).toContain('SIN frase')
  })

  it('npm run dist se niega a empaquetar la llave pública de ejemplo (salvo bandera explícita)', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
    expect(pkg.scripts['dist']!.startsWith('node scripts/check-license-key.mjs && ')).toBe(true)
    // En Windows git puede descargar con CRLF (core.autocrlf): la guardia y la comparación lo toleran.
    const source = readFileSync(join(ROOT, 'electron/services/license-public-key.ts'), 'utf8').replace(/\r\n/g, '\n')
    expect(source).toContain(LICENSE_PUBLIC_KEY_PEM.trim())
    expect(PLACEHOLDER_KEY_FINGERPRINT).toMatch(/^[0-9a-f]{64}$/)
    expect(checkLicenseKeySource(source, {})).toMatchObject({ ok: false, message: expect.stringContaining('EJEMPLO') })
    expect(checkLicenseKeySource(source, { POS_ALLOW_PLACEHOLDER_KEY: '1' })).toMatchObject({ ok: true, message: expect.stringContaining('AVISO') })
    expect(checkLicenseKeySource(source, { POS_ALLOW_PLACEHOLDER_KEY: 'true' })).toMatchObject({ ok: false })
    // Una llave propia (generada con keygen --embed) pasa.
    const k = io()
    expect(runCli(['keygen', '--out', join(dir, 'propia'), '--embed', join(dir, 'license-public-key.ts')], k.io)).toBe(0)
    expect(checkLicenseKeySource(readFileSync(join(dir, 'license-public-key.ts'), 'utf8'), {})).toMatchObject({ ok: true })
    expect(checkLicenseKeySource(source.replace(/\n/g, '\r\n'), {})).toMatchObject({ ok: false, message: expect.stringContaining('EJEMPLO') })
    expect(checkLicenseKeySource('sin llave', {})).toMatchObject({ ok: false })
    expect(checkLicenseKeySource('-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----', {})).toMatchObject({ ok: false })
    // Como script independiente: código de salida 1 con la llave de ejemplo.
    let status = 0
    try {
      execFileSync(process.execPath, [join(ROOT, 'scripts/check-license-key.mjs')], { stdio: 'pipe', env: { ...process.env, POS_ALLOW_PLACEHOLDER_KEY: '' } })
    } catch (error) {
      status = (error as { status: number }).status
    }
    expect(status).toBe(1)
  })
})

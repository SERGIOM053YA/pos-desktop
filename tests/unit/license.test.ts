import { generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CLOCK_RESET_MAX_MS, loadPublicKey, MACHINE_ID_PATTERN, parsePayload, TOKEN_PREFIX, verifyLicense, type LicensePayload } from '../../electron/services/license-token'
import { loadPrivateKey, newLicenseId, signLicense } from '../../tools/license-signer'
import { formatMachineId, regExePath, resolveMachineId, type MachineIdDeps } from '../../electron/services/machine-id'
import { LICENSE_PUBLIC_KEY_PEM } from '../../electron/services/license-public-key'

/** Par Ed25519 real generado en memoria para cada bloque de pruebas. */
function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  }
}

const MACHINE = formatMachineId('win:5f0b1c3e-2a4d-4e6f-8a9b-0c1d2e3f4a5b')
const OTHER = formatMachineId('win:00000000-0000-4000-8000-000000000000')

const payload = (over: Partial<LicensePayload> = {}): LicensePayload => ({
  v: 1,
  id: newLicenseId(),
  type: 'monthly',
  machineId: MACHINE,
  customer: 'Abarrotes La Esperanza',
  issuedAt: '2026-12-01T00:00:00.000Z',
  expiresAt: '2026-12-31T00:00:00.000Z',
  ...over
})

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url')

describe('huella del equipo (machine-id.ts)', () => {
  it('es estable, legible (5 grupos de 4 Crockford) y distinta por equipo', () => {
    expect(MACHINE).toMatch(MACHINE_ID_PATTERN)
    expect(formatMachineId('win:5F0B1C3E-2A4D-4E6F-8A9B-0C1D2E3F4A5B')).toBe(MACHINE)
    expect(formatMachineId(' win:5f0b1c3e-2a4d-4e6f-8a9b-0c1d2e3f4a5b \n')).toBe(MACHINE)
    expect(OTHER).not.toBe(MACHINE)
    expect(MACHINE).not.toMatch(/[ILOU]/)
  })

  const deps = (over: Partial<MachineIdDeps>): MachineIdDeps & { files: Map<string, string> } => {
    const files = new Map<string, string>()
    return {
      files,
      platform: 'win32',
      readWindowsGuid: () => null,
      readText: (p) => files.get(p) ?? null,
      writeNew: (p, c) => {
        if (files.has(p)) throw new Error('EEXIST')
        files.set(p, c)
      },
      ...over
    }
  }

  it('Windows usa MachineGuid; Linux /etc/machine-id; sin ellos, un respaldo persistido en userData', () => {
    expect(resolveMachineId('/ud/machine-id', deps({ readWindowsGuid: () => '5f0b1c3e-2a4d-4e6f-8a9b-0c1d2e3f4a5b' }))).toEqual({
      machineId: MACHINE,
      source: 'windows'
    })
    const linux = deps({ platform: 'linux' })
    linux.files.set('/etc/machine-id', 'a'.repeat(32) + '\n')
    expect(resolveMachineId('/ud/machine-id', linux).source).toBe('linux')
    const dbus = deps({ platform: 'linux' })
    dbus.files.set('/etc/machine-id', 'no-es-hex')
    dbus.files.set('/var/lib/dbus/machine-id', 'b'.repeat(32))
    expect(resolveMachineId('/ud/machine-id', dbus)).toEqual({ machineId: formatMachineId(`linux:${'b'.repeat(32)}`), source: 'linux' })

    const fallback = deps({ platform: 'darwin' })
    const first = resolveMachineId('/ud/machine-id', fallback)
    expect(first.source).toBe('fallback')
    expect(fallback.files.get('/ud/machine-id')).toMatch(/^[0-9a-f-]{36}$/)
    expect(resolveMachineId('/ud/machine-id', fallback).machineId).toBe(first.machineId)

    // Windows sin MachineGuid también cae al respaldo persistido.
    const winNoGuid = deps({})
    expect(resolveMachineId('/ud/machine-id', winNoGuid).source).toBe('fallback')
  })

  it('si otra instancia creó el archivo primero, usa el suyo', () => {
    const files = new Map<string, string>()
    const d: MachineIdDeps = {
      platform: 'darwin',
      readWindowsGuid: () => null,
      readText: (p) => files.get(p) ?? null,
      writeNew: (p) => {
        files.set(p, '11111111-1111-4111-8111-111111111111')
        throw new Error('EEXIST')
      }
    }
    expect(resolveMachineId('/ud/m', d).machineId).toBe(formatMachineId('local:11111111-1111-4111-8111-111111111111'))
  })
})

describe('tokens Ed25519 (license-token.ts)', () => {
  const keys = keyPair()

  it('emite y verifica owner_permanent, monthly y annual', () => {
    for (const p of [
      payload({ type: 'owner_permanent', expiresAt: null }),
      payload({ type: 'monthly' }),
      payload({ type: 'annual', expiresAt: '2027-12-01T00:00:00.000Z' })
    ]) {
      const token = signLicense(p, keys.privatePem)
      expect(token.startsWith(`${TOKEN_PREFIX}.`)).toBe(true)
      const result = verifyLicense(token, keys.publicPem, MACHINE)
      expect(result).toEqual({ ok: true, payload: p })
      // La huella se acepta en minúsculas (dictada por teléfono).
      expect(verifyLicense(token, keys.publicPem, MACHINE.toLowerCase()).ok).toBe(true)
      expect(verifyLicense(token, keys.publicPem, null).ok).toBe(true)
    }
  })

  it('MUTACIÓN: alterar cualquier carácter del token (payload, firma o prefijo) lo invalida siempre', () => {
    const token = signLicense(payload(), keys.privatePem)
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    let rejected = 0
    for (let i = 0; i < token.length; i++) {
      const c = token[i]!
      const replacement = c === '.' ? 'A' : alphabet[(alphabet.indexOf(c) + 1) % alphabet.length]!
      const mutated = token.slice(0, i) + replacement + token.slice(i + 1)
      const result = verifyLicense(mutated, keys.publicPem, MACHINE)
      expect(result.ok, `posición ${i}`).toBe(false)
      rejected++
    }
    expect(rejected).toBe(token.length)
  })

  it('MUTACIÓN: cambiar 1 byte de los bytes firmados o de la firma la invalida', () => {
    const token = signLicense(payload(), keys.privatePem)
    const [, body, sig] = token.split('.') as [string, string, string]
    const bodyBytes = Buffer.from(body, 'base64url')
    const sigBytes = Buffer.from(sig, 'base64url')
    for (let i = 0; i < bodyBytes.length; i++) {
      const copy = Buffer.from(bodyBytes)
      copy[i] = copy[i]! ^ 0x01
      expect(verifyLicense(`${TOKEN_PREFIX}.${copy.toString('base64url')}.${sig}`, keys.publicPem, null).ok).toBe(false)
    }
    for (let i = 0; i < sigBytes.length; i++) {
      const copy = Buffer.from(sigBytes)
      copy[i] = copy[i]! ^ 0x80
      const r = verifyLicense(`${TOKEN_PREFIX}.${body}.${copy.toString('base64url')}`, keys.publicPem, null)
      expect(r).toMatchObject({ ok: false, reason: 'signature' })
    }
  })

  it('payload modificado con la firma original (p. ej. extender el vencimiento o cambiar el tipo) se rechaza', () => {
    const token = signLicense(payload(), keys.privatePem)
    const sig = token.split('.')[2]
    const forged = { ...payload(), expiresAt: '2099-12-31T00:00:00.000Z' }
    expect(verifyLicense(`${TOKEN_PREFIX}.${b64(forged)}.${sig}`, keys.publicPem, MACHINE)).toMatchObject({ ok: false, reason: 'signature' })
    const permanent = { ...payload(), type: 'owner_permanent', expiresAt: null }
    expect(verifyLicense(`${TOKEN_PREFIX}.${b64(permanent)}.${sig}`, keys.publicPem, MACHINE)).toMatchObject({ ok: false, reason: 'signature' })
  })

  it('licencia de otro equipo, otra llave o firmada con la llave incluida en la app: rechazo', () => {
    const token = signLicense(payload(), keys.privatePem)
    expect(verifyLicense(token, keys.publicPem, OTHER)).toMatchObject({ ok: false, reason: 'machine' })
    expect(verifyLicense(token, keyPair().publicPem, MACHINE)).toMatchObject({ ok: false, reason: 'signature' })
    expect(verifyLicense(token, LICENSE_PUBLIC_KEY_PEM, MACHINE)).toMatchObject({ ok: false, reason: 'signature' })
  })

  it('formato estricto: prefijo, 3 partes, base64url canónico, firma de 64 bytes, tamaño máximo', () => {
    const token = signLicense(payload(), keys.privatePem)
    const [, body, sig] = token.split('.') as [string, string, string]
    for (const bad of [
      '',
      'POS1',
      `POS2.${body}.${sig}`,
      `${body}.${sig}`,
      `POS1.${body}.${sig}.extra`,
      `POS1.${body}=.${sig}`,
      `POS1.${body}.${sig}==`,
      `POS1.${body}.${sig.slice(0, -4)}`,
      `POS1.${body}+.${sig}`,
      `POS1.${body}.${'A'.repeat(5000)}`
    ]) {
      expect(verifyLicense(bad, keys.publicPem, MACHINE), bad.slice(0, 30)).toMatchObject({ ok: false })
    }
    expect(verifyLicense(42 as unknown as string, keys.publicPem, MACHINE)).toMatchObject({ ok: false, reason: 'format' })
  })

  it('payload firmado pero con forma inválida (claves extra, tipo trial, fechas incoherentes) se rechaza', () => {
    const { privateKey } = { privateKey: loadPrivateKey(keys.privatePem) }
    const signRaw = (obj: unknown) => {
      const body = `${TOKEN_PREFIX}.${b64(obj)}`
      return `${body}.${sign(null, Buffer.from(body, 'ascii'), privateKey).toString('base64url')}`
    }
    const cases: unknown[] = [
      { ...payload(), extra: 1 },
      { ...payload(), type: 'trial' },
      { ...payload(), v: 2 },
      { ...payload(), type: 'owner_permanent' },
      { ...payload(), expiresAt: null },
      { ...payload(), expiresAt: '2026-11-01T00:00:00.000Z' },
      { ...payload(), issuedAt: 'ayer' },
      { ...payload(), machineId: 'abc' },
      { ...payload(), customer: '   ' },
      { ...payload(), customer: 'x'.repeat(121) },
      { ...payload(), id: 'corto' },
      [1, 2]
    ]
    for (const c of cases) expect(verifyLicense(signRaw(c), keys.publicPem, null)).toMatchObject({ ok: false, reason: 'payload' })
    const notJson = `${TOKEN_PREFIX}.${Buffer.from('{no json', 'utf8').toString('base64url')}`
    expect(verifyLicense(`${notJson}.${sign(null, Buffer.from(notJson, 'ascii'), privateKey).toString('base64url')}`, keys.publicPem, null)).toMatchObject({
      ok: false,
      reason: 'payload'
    })
    expect(parsePayload(null)).toBeNull()
  })

  it('signLicense valida antes de firmar y las llaves deben ser Ed25519', () => {
    expect(() => signLicense({ ...payload(), type: 'trial' as never }, keys.privatePem)).toThrow('no válidos')
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 })
    expect(() => loadPublicKey(rsa.publicKey)).toThrow('Ed25519')
    expect(() => loadPrivateKey(rsa.privateKey)).toThrow('Ed25519')
    const token = signLicense(payload(), keys.privatePem)
    expect(verifyLicense(token, rsa.publicKey, MACHINE)).toMatchObject({ ok: false, reason: 'signature' })
    expect(verifyLicense(token, 'no es pem', MACHINE)).toMatchObject({ ok: false, reason: 'signature' })
  })

  it('la llave incluida en la aplicación es una llave PÚBLICA Ed25519 (nunca privada)', () => {
    expect(loadPublicKey(LICENSE_PUBLIC_KEY_PEM).asymmetricKeyType).toBe('ed25519')
    expect(LICENSE_PUBLIC_KEY_PEM).not.toContain('PRIVATE')
  })
})

describe('Ronda 2: ajuste de reloj firmado y reg.exe absoluto', () => {
  it('clock_reset: vence a más tardar 72 h después de emitirse y nunca es «permanente»', () => {
    expect(CLOCK_RESET_MAX_MS).toBe(72 * 60 * 60 * 1000)
    const issuedAt = '2026-12-01T00:00:00.000Z'
    const at = (h: number) => new Date(Date.parse(issuedAt) + h * 3_600_000).toISOString()
    expect(parsePayload(payload({ type: 'clock_reset', issuedAt, expiresAt: at(48) }))).not.toBeNull()
    expect(parsePayload(payload({ type: 'clock_reset', issuedAt, expiresAt: at(72) }))).not.toBeNull()
    expect(parsePayload(payload({ type: 'clock_reset', issuedAt, expiresAt: at(72.001) }))).toBeNull()
    expect(parsePayload(payload({ type: 'clock_reset', issuedAt, expiresAt: null }))).toBeNull()
    expect(parsePayload(payload({ type: 'clock_reset', issuedAt, expiresAt: at(-1) }))).toBeNull()
  })

  it('reg.exe se invoca por ruta absoluta de System32, nunca por PATH', () => {
    expect(regExePath({ SystemRoot: 'C:\\Windows' })).toBe('C:\\Windows\\System32\\reg.exe')
    expect(regExePath({ SYSTEMROOT: 'D:\\WIN' })).toBe('D:\\WIN\\System32\\reg.exe')
    expect(regExePath({ windir: 'E:/Windows' })).toBe('E:\\Windows\\System32\\reg.exe')
    // Valores relativos o sin unidad (manipulables) caen al valor por defecto.
    for (const bad of ['Windows', '.\\x', '\\\\servidor\\share', '']) expect(regExePath({ SystemRoot: bad })).toBe('C:\\Windows\\System32\\reg.exe')
    expect(regExePath({})).toBe('C:\\Windows\\System32\\reg.exe')
  })
})

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { argon2id } from 'hash-wasm'
import { describe, expect, it } from 'vitest'
import { createScryptHasher, parseScryptHash, PRODUCTION_SCRYPT } from '../../electron/services/password'

/** CONF-004: hash de contraseñas con scrypt de node:crypto, sin @node-rs/argon2. */

const ROOT = resolve(__dirname, '../..')
const hasher = createScryptHasher({ N: 1024, r: 8, p: 1 })

/** Reemplaza un campo (`$`-separado) de un hash válido. */
function withPart(hashed: string, index: number, value: string): string {
  const parts = hashed.split('$')
  parts[index] = value
  return parts.join('$')
}

describe('createScryptHasher', () => {
  it('usa los parámetros OWASP por defecto y el formato versionado scrypt$v1$N$r$p$sal$hash', async () => {
    expect(PRODUCTION_SCRYPT).toEqual({ N: 32768, r: 8, p: 1 })
    const hashed = await createScryptHasher().hash('Secreta123')
    expect(hashed).toMatch(/^scrypt\$v1\$32768\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/)
    expect(parseScryptHash(hashed)?.salt).toHaveLength(16)
    expect(parseScryptHash(hashed)?.key).toHaveLength(32)
    expect(await createScryptHasher().verify(hashed, 'Secreta123')).toBe(true)
  })

  it('genera un hash distinto para la misma contraseña (sal aleatoria de 16 bytes)', async () => {
    const a = await hasher.hash('Secreta123')
    const b = await hasher.hash('Secreta123')
    expect(a).not.toBe(b)
    expect(a.split('$')[5]).not.toBe(b.split('$')[5])
    expect(await hasher.verify(a, 'Secreta123')).toBe(true)
    expect(await hasher.verify(b, 'Secreta123')).toBe(true)
  })

  it('rechaza una contraseña incorrecta, vacía o que solo difiere en mayúsculas', async () => {
    const hashed = await hasher.hash('Secreta123')
    expect(await hasher.verify(hashed, 'Secreta124')).toBe(false)
    expect(await hasher.verify(hashed, 'secreta123')).toBe(false)
    expect(await hasher.verify(hashed, '')).toBe(false)
    expect(await hasher.verify(hashed, 'Secreta123 ')).toBe(false)
  })

  it('verifica con los parámetros guardados en el hash, no con los del hasher actual', async () => {
    const old = await createScryptHasher({ N: 2048, r: 8, p: 1 }).hash('Secreta123')
    expect(await hasher.verify(old, 'Secreta123')).toBe(true)
    expect(hasher.needsRehash(old)).toBe(true)
    expect(hasher.needsRehash(await hasher.hash('x'))).toBe(false)
  })

  it('devuelve false sin lanzar ante hashes vacíos, truncados, manipulados o de formato desconocido', async () => {
    const good = await hasher.hash('Secreta123')
    const key = good.split('$')[6]!
    const flipped = (key[0] === 'A' ? 'B' : 'A') + key.slice(1)
    const bad: unknown[] = [
      '',
      null,
      undefined,
      42,
      'scrypt',
      good.slice(0, -1),
      good.slice(0, -10),
      good + 'A',
      good + '$extra',
      good.replace('scrypt$v1', 'scrypt$v2'),
      good.replace('scrypt$', 'SCRYPT$'),
      withPart(good, 6, flipped),
      withPart(good, 5, 'AAAAAAAAAAAAAAAAAAAAAA'),
      withPart(good, 5, 'AAAA'),
      withPart(good, 6, key.slice(0, 20)),
      withPart(good, 6, key.replace(/.$/, '!')),
      '$2b$10$abcdefghijklmnopqrstuuJ1rZlqgOvGkhWtWOqYI8jPyjFz9iFJu',
      'x'.repeat(10_000)
    ]
    for (const h of bad) {
      await expect(hasher.verify(h as string, 'Secreta123')).resolves.toBe(false)
    }
  })

  it('rechaza parámetros fuera de rango sin intentar derivar (protección contra DoS)', async () => {
    const good = await hasher.hash('Secreta123')
    const invalid = [
      withPart(good, 2, '1000'), // N no es potencia de 2
      withPart(good, 2, '0'),
      withPart(good, 2, '1'),
      withPart(good, 2, String(2 ** 20)), // 1 GiB de memoria
      withPart(good, 2, '01024'), // sin ceros a la izquierda
      withPart(good, 2, '-1024'),
      withPart(good, 2, '1024.0'),
      withPart(good, 2, '1e3'),
      withPart(good, 3, '0'),
      withPart(good, 3, '1000'),
      withPart(good, 4, '0'),
      withPart(good, 4, '64'),
      withPart(withPart(good, 2, String(2 ** 16)), 3, '16') // 128 MiB: excede maxmem
    ]
    for (const h of invalid) {
      expect(parseScryptHash(h)).toBeNull()
      const start = Date.now()
      await expect(hasher.verify(h, 'Secreta123')).resolves.toBe(false)
      expect(Date.now() - start).toBeLessThan(1000)
    }
  })

  it('no acepta parámetros de creación inseguros', () => {
    expect(() => createScryptHasher({ N: 1000, r: 8, p: 1 })).toThrow()
    expect(() => createScryptHasher({ N: 2 ** 20, r: 8, p: 1 })).toThrow()
  })

  it('no bloquea el hilo principal: los hashes corren en paralelo con el event loop', async () => {
    let ticks = 0
    const timer = setInterval(() => ticks++, 1)
    await Promise.all([hasher.hash('a'), hasher.hash('b'), createScryptHasher().hash('c')])
    clearInterval(timer)
    expect(ticks).toBeGreaterThan(0)
  })
})

describe('compatibilidad con hashes Argon2id ya instalados', () => {
  // Bases creadas por versiones anteriores (Argon2id PHC). Se verifican con hash-wasm (WebAssembly)
  // y el inicio de sesión los sustituye por scrypt (needsRehash = true).
  const legacy = () =>
    argon2id({
      password: 'Secreta123',
      salt: new Uint8Array(16).fill(7),
      parallelism: 1,
      iterations: 2,
      memorySize: 1024,
      hashLength: 32,
      outputType: 'encoded'
    })

  it('verifica un hash Argon2id heredado y pide regenerarlo', async () => {
    const hashed = await legacy()
    expect(hashed.startsWith('$argon2id$v=19$m=1024,t=2,p=1$')).toBe(true)
    expect(await hasher.verify(hashed, 'Secreta123')).toBe(true)
    expect(await hasher.verify(hashed, 'Secreta124')).toBe(false)
    expect(hasher.needsRehash(hashed)).toBe(true)
  })

  it('rechaza Argon2 manipulado o con costo excesivo sin lanzar', async () => {
    const hashed = await legacy()
    for (const h of [
      hashed.replace('m=1024', 'm=4194304'),
      hashed.replace('t=2', 't=500'),
      hashed.replace('$argon2id$', '$argon2i$'),
      hashed.slice(0, -4),
      hashed.replace(/.$/, '!')
    ]) {
      await expect(hasher.verify(h, 'Secreta123')).resolves.toBe(false)
    }
  })
})

describe('@node-rs/argon2 eliminado (CONF-004)', () => {
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = join(dir, name)
      return statSync(full).isDirectory() ? sources(full) : /\.(ts|tsx|js|mjs|cjs|json|yml)$/.test(name) ? [full] : []
    })
  }

  it('ni package.json, ni package-lock.json, ni electron-builder.yml, ni electron/ lo mencionan', () => {
    const files = [join(ROOT, 'package.json'), join(ROOT, 'package-lock.json'), join(ROOT, 'electron-builder.yml'), ...sources(join(ROOT, 'electron'))]
    for (const file of files) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/@node-rs\/argon2/)
    }
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
    expect({ ...pkg.dependencies, ...pkg.devDependencies }).not.toHaveProperty('@node-rs/argon2')
  })
})

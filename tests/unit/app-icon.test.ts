import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

/** PKG-001: build/icon.ico es un ICO válido, multi-resolución, y está configurado en el instalador. */

const root = resolve(import.meta.dirname, '..', '..')
const ico = readFileSync(resolve(root, 'build', 'icon.ico'))

interface Entry {
  width: number
  height: number
  bitCount: number
  data: Buffer
}

function entries(buf: Buffer): Entry[] {
  expect(buf.readUInt16LE(0)).toBe(0)
  expect(buf.readUInt16LE(2)).toBe(1) // 1 = icono
  const count = buf.readUInt16LE(4)
  return Array.from({ length: count }, (_, i) => {
    const e = 6 + i * 16
    const size = buf.readUInt32LE(e + 8)
    const offset = buf.readUInt32LE(e + 12)
    expect(offset + size).toBeLessThanOrEqual(buf.length)
    return { width: buf[e] || 256, height: buf[e + 1] || 256, bitCount: buf.readUInt16LE(e + 6), data: buf.subarray(offset, offset + size) }
  })
}

describe('build/icon.ico', () => {
  it('trae 16, 32, 48, 64, 128 y 256 px a 32 bits', () => {
    const list = entries(ico)
    expect(list.map((e) => e.width)).toEqual([16, 32, 48, 64, 128, 256])
    for (const e of list) {
      expect(e.height).toBe(e.width)
      expect(e.bitCount).toBe(32)
    }
  })

  it('cada imagen es un DIB o PNG coherente con su tamaño y no está vacía', () => {
    for (const e of entries(ico)) {
      if (e.data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        expect(e.data.readUInt32BE(16)).toBe(e.width)
        expect(e.data.readUInt32BE(20)).toBe(e.height)
        // Descomprime IDAT para comprobar que hay píxeles opacos.
        let p = 8
        const idat: Buffer[] = []
        while (p < e.data.length) {
          const len = e.data.readUInt32BE(p)
          const type = e.data.toString('ascii', p + 4, p + 8)
          if (type === 'IDAT') idat.push(e.data.subarray(p + 8, p + 8 + len))
          p += 12 + len
        }
        const raw = inflateSync(Buffer.concat(idat))
        expect(raw.length).toBe(e.height * (e.width * 4 + 1))
        expect(raw.some((v, i) => i % (e.width * 4 + 1) % 4 === 0 && v === 255)).toBe(true)
      } else {
        expect(e.data.readUInt32LE(0)).toBe(40)
        expect(e.data.readInt32LE(4)).toBe(e.width)
        expect(e.data.readInt32LE(8)).toBe(e.height * 2)
        expect(e.data.readUInt16LE(14)).toBe(32)
        const pixels = e.data.subarray(40, 40 + e.width * e.height * 4)
        const opaque = pixels.filter((_, i) => i % 4 === 3 && pixels[i] === 255).length
        expect(opaque).toBeGreaterThan((e.width * e.height) / 2)
      }
    }
  })

  it('está referenciado por electron-builder y por la ventana principal', () => {
    const yml = readFileSync(resolve(root, 'electron-builder.yml'), 'utf8')
    // win.icon: la clave `icon` dentro del bloque `win:` (hasta la siguiente clave de primer nivel).
    const lines = yml.split(/\r?\n/)
    const win = lines.indexOf('win:')
    const next = lines.findIndex((l, i) => i > win && /^\S/.test(l))
    expect(win).toBeGreaterThanOrEqual(0)
    expect(lines.slice(win + 1, next).map((l) => l.trim())).toContain('icon: build/icon.ico')
    expect(yml).toContain('from: build/icon.ico')
    const main = readFileSync(resolve(root, 'electron', 'main.ts'), 'utf8')
    expect(main).toContain('icon: windowIconPath()')
  })
})

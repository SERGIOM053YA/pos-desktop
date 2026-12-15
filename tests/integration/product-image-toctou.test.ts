import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PRODUCT_IMAGE_MAX_BYTES } from '@shared/product-image'
import { makeTempDir, openFilesUnder, removeTempDir } from '../helpers/temp-dir'

/**
 * Ronda 2 · TOCTOU: un archivo que pasa la comprobación de tamaño con fstat y luego resulta más grande al
 * leerlo (creció entre ambos pasos) debe rechazarse; nunca se trunca y acepta en silencio.
 */

const lie = vi.hoisted(() => ({ size: null as number | null }))
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>()
  return {
    ...real,
    fstatSync: ((fd: number, options?: unknown) => {
      const stat = real.fstatSync(fd, options as never)
      if (lie.size !== null) Object.defineProperty(stat, 'size', { value: lie.size })
      return stat
    }) as typeof real.fstatSync
  }
})

let dir: string
beforeEach(() => {
  dir = makeTempDir('pos-img-toctou-')
  lie.size = null
})
afterEach(() => {
  lie.size = null
  expect(openFilesUnder(dir)).toEqual([])
  removeTempDir(dir)
})

describe('ProductImageStore.importFrom ante un archivo que crece', () => {
  it('fstat dice 10 bytes pero el archivo tiene 5 MB + 1: se rechaza y no se guarda nada', async () => {
    const { ProductImageStore } = await import('../../electron/services/product-image.service')
    const big = Buffer.alloc(PRODUCT_IMAGE_MAX_BYTES + 1)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(big)
    const source = join(dir, 'crece.png')
    writeFileSync(source, big)
    const imagesDir = join(dir, 'product-images')
    mkdirSync(imagesDir)
    const store = new ProductImageStore(imagesDir)
    lie.size = 10
    expect(() => store.importFrom(source)).toThrow(/5 MB/)
    expect(readdirSync(imagesDir)).toEqual([])
    // Control: el mismo archivo con fstat real también se rechaza (por la primera comprobación).
    lie.size = null
    expect(() => store.importFrom(source)).toThrow(/5 MB/)
  })
})

import { describe, expect, it, vi } from 'vitest'

// Ronda 3: Windows devuelve EBUSY cuando el .xlsx está abierto en Excel. No se puede reproducir
// de forma portable con un archivo real, así que se simula el error de escritura.
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>()
  return {
    ...real,
    existsSync: () => false,
    writeFileSync: (path: string) => {
      const code = path.includes('ocupado') ? 'EBUSY' : path.includes('lleno') ? 'ENOSPC' : null
      if (code) throw Object.assign(new Error(`${code}: simulado`), { code })
    }
  }
})

const { writeExportFile } = await import('../../electron/services/export-file')

describe('writeExportFile: archivo abierto en Excel (EBUSY)', () => {
  it('EBUSY se informa como CONFLICT con un mensaje claro', () => {
    expect(() => writeExportFile('C:\\x\\ocupado.xlsx', Buffer.from('y'))).toThrow(
      expect.objectContaining({ code: 'CONFLICT', message: expect.stringContaining('abierto en otro programa (por ejemplo Excel)') })
    )
  })

  it('otros errores de escritura (disco lleno) se propagan sin disfrazarse', () => {
    expect(() => writeExportFile('C:\\x\\lleno.xlsx', Buffer.from('y'))).toThrow(/ENOSPC/)
  })
})

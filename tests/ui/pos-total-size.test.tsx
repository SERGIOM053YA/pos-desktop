import { describe, expect, it } from 'vitest'
import { totalFontSize } from '@/pages/pos/PosPage'
import { money } from '@/lib/utils'

/** El total del POS se reduce según su largo en lugar de truncarse (hallazgo del árbitro, ronda 1). */
describe('totalFontSize', () => {
  it('limita el tamaño máximo para importes cortos', () => {
    expect(totalFontSize(money(4550))).toMatch(/^min\(2\.6rem, calc\(100cqw \/ [\d.]+\)\)$/)
  })

  it('reduce el tamaño a medida que crece el importe (6 y 7 dígitos)', () => {
    const divisor = (s: string) => Number(/\/ ([\d.]+)\)/.exec(s)![1])
    const small = divisor(totalFontSize(money(4550)))
    const big = divisor(totalFontSize(money(12_345_678)))
    const huge = divisor(totalFontSize(money(123_456_789)))
    expect(big).toBeGreaterThan(small)
    expect(huge).toBeGreaterThan(big)
    expect(huge).toBeCloseTo(money(123_456_789).length * 0.62, 2)
  })
})

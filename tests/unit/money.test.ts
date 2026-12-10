import { describe, expect, it } from 'vitest'
import { cashChange, centsToInput, divRoundHalfUp, formatMoney, lineAmount, MoneyError, parseMoney, percentOf } from '@shared/money'

describe('divRoundHalfUp', () => {
  it('redondea medio hacia arriba al centavo', () => {
    expect(divRoundHalfUp(25, 10)).toBe(3) // 2.5 → 3
    expect(divRoundHalfUp(24, 10)).toBe(2) // 2.4 → 2
    expect(divRoundHalfUp(26, 10)).toBe(3)
    expect(divRoundHalfUp(0, 7)).toBe(0)
  })

  it('es simétrico con negativos', () => {
    expect(divRoundHalfUp(-25, 10)).toBe(-3)
    expect(divRoundHalfUp(-24, 10)).toBe(-2)
  })

  it('rechaza denominador cero o negativo y valores no enteros', () => {
    expect(() => divRoundHalfUp(10, 0)).toThrow(MoneyError)
    expect(() => divRoundHalfUp(10, -1)).toThrow(MoneyError)
    expect(() => divRoundHalfUp(1.5, 1)).toThrow(MoneyError)
  })
})

describe('lineAmount (RF-008)', () => {
  it('CA-008: 350 g de jamón a $180.00/kg cobra $63.00', () => {
    expect(lineAmount(350, 18000, 1000)).toBe(6300)
  })

  it('por pieza el factor es 1', () => {
    expect(lineAmount(3, 1250, 1)).toBe(3750)
  })

  it('redondea una sola vez por línea', () => {
    // 333 g × $10.01/kg = 3333.33 ¢ → 3333; 335 g × 1001 = 335.335 → 335
    expect(lineAmount(333, 1001, 100)).toBe(3333)
    expect(lineAmount(335, 1001, 1000)).toBe(335)
    // 125 g × $0.10/kg = 12.5 ¢ / 1000 → 0.0125 → 0; 5 g × 100 ¢ = 0.5 → 1
    expect(lineAmount(5, 100, 1000)).toBe(1)
  })

  it('no admite cantidades o precios negativos ni desbordamiento', () => {
    expect(() => lineAmount(-1, 100, 1)).toThrow(MoneyError)
    expect(() => lineAmount(1, -100, 1)).toThrow(MoneyError)
    expect(() => lineAmount(Number.MAX_SAFE_INTEGER, 1000, 1)).toThrow(MoneyError)
  })
})

describe('parseMoney / formatMoney', () => {
  it('convierte texto a centavos sin float', () => {
    expect(parseMoney('125.50')).toBe(12550)
    expect(parseMoney('125.5')).toBe(12550)
    expect(parseMoney('$1,250.00')).toBe(125000)
    expect(parseMoney('80')).toBe(8000)
    expect(parseMoney('.5')).toBe(50)
    expect(parseMoney('0.1')).toBe(10)
    expect(parseMoney('19.99')).toBe(1999)
  })

  it('rechaza texto inválido, negativos y más de 2 decimales', () => {
    for (const bad of ['', 'abc', '-5', '1.234', '1,23', '12a', '.']) expect(parseMoney(bad)).toBeNull()
  })

  it('formatea pesos mexicanos', () => {
    expect(formatMoney(12550)).toBe('$125.50')
    expect(formatMoney(5)).toBe('$0.05')
    expect(formatMoney(123456789)).toBe('$1,234,567.89')
    expect(formatMoney(-500)).toBe('-$5.00')
    expect(centsToInput(125000)).toBe('1250.00')
  })
})

describe('cambio y porcentajes', () => {
  it('calcula el cambio y rechaza pago insuficiente', () => {
    expect(cashChange(20000, 6300)).toBe(13700)
    expect(cashChange(6300, 6300)).toBe(0)
    expect(() => cashChange(6000, 6300)).toThrow(MoneyError)
  })

  it('porcentaje en puntos base con redondeo', () => {
    expect(percentOf(10000, 500)).toBe(500) // 5 % de $100
    expect(percentOf(999, 1000)).toBe(100) // 99.9 → 100
  })
})

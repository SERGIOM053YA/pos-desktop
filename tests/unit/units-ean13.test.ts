import { describe, expect, it } from 'vitest'
import { ean13CheckDigit, internalEan13, isValidCode128, isValidEan13, isValidUpcA } from '@shared/ean13'
import { decimalsForFactor, fromBaseQty, toBaseQty } from '@shared/units'

describe('conversión de unidades (RF-008)', () => {
  it('kg y litros a unidad base entera', () => {
    expect(toBaseQty('0.350', 1000)).toBe(350)
    expect(toBaseQty('15', 1000)).toBe(15000)
    expect(toBaseQty('1.5', 1000)).toBe(1500)
    expect(toBaseQty('.25', 1000)).toBe(250)
    expect(toBaseQty('0.35000', 1000)).toBe(350)
  })

  it('piezas no admiten fracciones', () => {
    expect(toBaseQty('3', 1)).toBe(3)
    expect(toBaseQty('3.0', 1)).toBe(3)
    expect(toBaseQty('2.5', 1)).toBeNull()
  })

  it('rechaza cero, negativos, texto y precisión de más', () => {
    for (const bad of ['0', '0.000', '-1', 'abc', '', '0.3505']) expect(toBaseQty(bad, 1000)).toBeNull()
  })

  it('de unidad base a texto comercial', () => {
    expect(fromBaseQty(14650, 1000)).toBe('14.65')
    expect(fromBaseQty(350, 1000)).toBe('0.35')
    expect(fromBaseQty(15000, 1000)).toBe('15')
    expect(fromBaseQty(7, 1)).toBe('7')
    expect(fromBaseQty(-350, 1000)).toBe('-0.35')
  })

  it('el factor debe ser potencia de 10', () => {
    expect(decimalsForFactor(1000)).toBe(3)
    expect(() => decimalsForFactor(12)).toThrow()
    expect(() => decimalsForFactor(0)).toThrow()
  })
})

describe('EAN-13 (RF-005, CA-006)', () => {
  it('dígito verificador de códigos reales', () => {
    expect(ean13CheckDigit('400638133393')).toBe(1) // 4006381333931
    expect(ean13CheckDigit('750100011101')).toBe(5) // 7501000111015
    expect(isValidEan13('7501000111015')).toBe(true)
    expect(isValidEan13('4006381333931')).toBe(true)
    expect(isValidEan13('4006381333932')).toBe(false)
    expect(isValidEan13('400638133393')).toBe(false)
  })

  it('genera códigos internos con prefijo 2 y verificador válido', () => {
    const code = internalEan13(1)
    expect(code).toHaveLength(13)
    expect(code.startsWith('200000000001')).toBe(true)
    expect(isValidEan13(code)).toBe(true)
    expect(isValidEan13(internalEan13(99_999_999_999))).toBe(true)
  })

  it('rechaza secuencias fuera de rango', () => {
    expect(() => internalEan13(0)).toThrow()
    expect(() => internalEan13(100_000_000_000)).toThrow()
  })

  it('UPC-A y Code 128', () => {
    expect(isValidUpcA('036000291452')).toBe(true)
    expect(isValidUpcA('036000291453')).toBe(false)
    expect(isValidCode128('ANAQUEL-A1')).toBe(true)
    expect(isValidCode128('')).toBe(false)
    expect(isValidCode128('ñ')).toBe(false)
  })
})

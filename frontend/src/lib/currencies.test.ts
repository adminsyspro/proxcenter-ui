/**
 * The currencies a price can be set in: the offered list and its labels.
 */
import { describe, expect, it } from 'vitest'

import { CURRENCY_CODES, currencyLabel, isCurrencyCode } from './currencies'

describe('currencies', () => {
  it('offers ISO 4217 codes only, each once', () => {
    expect(CURRENCY_CODES.every(c => /^[A-Z]{3}$/.test(c))).toBe(true)
    expect(new Set(CURRENCY_CODES).size).toBe(CURRENCY_CODES.length)
    expect(CURRENCY_CODES).toContain('CAD')
  })

  it('accepts an offered code only', () => {
    expect(isCurrencyCode('EUR')).toBe(true)
    expect(isCurrencyCode('XYZ')).toBe(false)
    expect(isCurrencyCode('eur')).toBe(false)
  })

  it('names a code in the reader language, and keeps the bare code when no name is known', () => {
    expect(currencyLabel('CAD', 'fr')).toBe('CAD - dollar canadien')
    expect(currencyLabel('CAD', 'en')).toBe('CAD - Canadian Dollar')
    expect(currencyLabel('XYZ', 'en')).toBe('XYZ')
    expect(currencyLabel('CAD', 'not a locale!')).toBe('CAD')
  })
})

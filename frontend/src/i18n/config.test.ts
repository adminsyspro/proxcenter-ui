import { describe, it, expect } from 'vitest'
import { locales, localeNames, localeFlags, localeCountryCodes, defaultLocale } from './config'

describe('i18n config', () => {
  it('includes Korean, Spanish and Traditional Chinese locales', () => {
    expect(locales).toContain('ko')
    expect(locales).toContain('es')
    expect(locales).toContain('zh-TW')
  })

  it('has names for all locales', () => {
    for (const loc of locales) {
      expect(localeNames[loc]).toBeTruthy()
    }
    expect(localeNames.ko).toBe('한국어')
    expect(localeNames.es).toBe('Español')
    expect(localeNames['zh-TW']).toBe('繁體中文')
  })

  it('has flags for all locales', () => {
    for (const loc of locales) {
      expect(localeFlags[loc]).toBeTruthy()
    }
    expect(localeFlags['zh-TW']).toBe('🇹🇼')
  })

  it('has country codes for all locales', () => {
    for (const loc of locales) {
      expect(localeCountryCodes[loc]).toBeTruthy()
    }
    expect(localeCountryCodes.ko).toBe('KR')
    expect(localeCountryCodes.es).toBe('ES')
    expect(localeCountryCodes['zh-TW']).toBe('TW')
  })

  it('default locale is en', () => {
    expect(defaultLocale).toBe('en')
  })
})

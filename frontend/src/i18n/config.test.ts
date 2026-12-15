import { describe, it, expect } from 'vitest'
import { locales, localeNames, localeFlags, localeCountryCodes, defaultLocale, matchAcceptLanguage } from './config'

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

describe('matchAcceptLanguage', () => {
  it.each([
    ['zh-TW,zh;q=0.9,en;q=0.8', 'zh-TW'],
    ['zh-tw', 'zh-TW'],
    ['zh-Hant', 'zh-TW'],
    ['zh-Hant-TW', 'zh-TW'],
    ['zh-HK,zh;q=0.9', 'zh-TW'],
    ['zh-MO', 'zh-TW'],
    ['zh_TW', 'zh-TW'],
    ['zh-CN,zh;q=0.9', 'zh-CN'],
    ['zh', 'zh-CN'],
    ['zh-SG', 'zh-CN'],
    ['zh-Hans', 'zh-CN'],
    ['zh-Hans-HK', 'zh-CN'],
    ['fr-FR,fr;q=0.9', 'fr'],
    ['de-CH', 'de'],
    ['it-IT,es;q=0.8', 'es'],
    ['*,ko;q=0.5', 'ko'],
  ])('resolves %s to %s', (header, expected) => {
    expect(matchAcceptLanguage(header)).toBe(expected)
  })

  it.each([[null], [undefined], [''], ['it-IT,pt;q=0.9'], ['*']])('returns undefined for %s', header => {
    expect(matchAcceptLanguage(header)).toBeUndefined()
  })
})

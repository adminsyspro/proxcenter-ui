// src/i18n/config.ts
export const locales = ['fr', 'en', 'de', 'zh-CN', 'zh-TW', 'ko', 'es'] as const
export type Locale = (typeof locales)[number]

export const defaultLocale: Locale = 'en'

// Labels for each locale
export const localeNames: Record<Locale, string> = {
  fr: 'Français',
  en: 'English',
  de: 'Deutsch',
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  ko: '한국어',
  es: 'Español',
}

// Flag emojis for each locale. Kept for any consumer that wants raw text;
// most UI should prefer `<CountryFlag code={localeCountryCodes[loc]} />`
// because Chrome/Edge on Windows can't render flag emojis natively.
export const localeFlags: Record<Locale, string> = {
  fr: '🇫🇷',
  en: '🇬🇧',
  de: '🇩🇪',
  'zh-CN': '🇨🇳',
  'zh-TW': '🇹🇼',
  ko: '🇰🇷',
  es: '🇪🇸',
}

// ISO-3166-1 alpha-2 country codes per locale, used by the <CountryFlag>
// image component (cross-OS / cross-browser flag rendering).
export const localeCountryCodes: Record<Locale, string> = {
  fr: 'FR',
  en: 'GB',
  de: 'DE',
  'zh-CN': 'CN',
  'zh-TW': 'TW',
  ko: 'KR',
  es: 'ES',
}

// Chinese has two shipped locales, so a bare "zh" or a region the UI has no
// file for must be routed by script: Traditional for Hant and for Taiwan,
// Hong Kong and Macau, Simplified for everything else.
const traditionalChineseRegions = new Set(['tw', 'hk', 'mo'])

function chineseLocale(subtags: string[]): Locale {
  if (subtags.includes('hans')) return 'zh-CN'
  if (subtags.includes('hant')) return 'zh-TW'

  return subtags.some(tag => traditionalChineseRegions.has(tag)) ? 'zh-TW' : 'zh-CN'
}

/**
 * First locale of an Accept-Language header that ProxCenter ships, or
 * undefined when none matches. Exact tag first, then Chinese by script or
 * region, then the two-letter language ("fr-FR" -> "fr"). Single source for
 * the proxy, the next-intl request config and the AI routes, so the UI and
 * an AI answer never resolve the same browser to two languages.
 */
export function matchAcceptLanguage(header: string | null | undefined): Locale | undefined {
  if (!header) return undefined

  for (const entry of header.split(',').map(part => part.split(';')[0].trim().toLowerCase())) {
    if (!entry || entry === '*') continue

    const exact = locales.find(loc => loc.toLowerCase() === entry)

    if (exact) return exact

    const subtags = entry.split(/[-_]/)

    if (subtags[0] === 'zh') return chineseLocale(subtags.slice(1))

    const prefixMatch = locales.find(loc => loc.toLowerCase() === subtags[0])

    if (prefixMatch) return prefixMatch
  }

  return undefined
}

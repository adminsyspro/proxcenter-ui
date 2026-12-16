import { describe, expect, it } from 'vitest'

import { locales } from '@/i18n/config'

import { muiLocaleTheme } from './muiLocale'

// English is MUI's built-in default: its locale object overrides nothing for the pagination.
const pagination = (locale: string | undefined) => (muiLocaleTheme(locale) as any).components?.MuiTablePagination?.defaultProps?.labelRowsPerPage
const grid = (locale: string | undefined) => (muiLocaleTheme(locale) as any).components?.MuiDataGrid?.defaultProps?.localeText?.noRowsLabel

describe('muiLocaleTheme', () => {
  it('gives every served locale its MUI and data grid texts', () => {
    for (const locale of locales) {
      if (locale !== 'en') expect(pagination(locale), locale).toBeTruthy()
      expect(grid(locale), locale).toBeTruthy()
    }
  })

  it('translates the pagination label instead of keeping English', () => {
    expect(pagination('de')).toBe('Zeilen pro Seite:')
    expect(pagination('fr')).toBe('Lignes par page :')
    expect(pagination('zh-TW')).not.toBe(pagination('zh-CN'))
  })

  it('falls back to English for an unknown or missing locale', () => {
    expect(pagination('it')).toBeUndefined()
    expect(pagination(undefined)).toBeUndefined()
    expect(grid('it')).toBe(grid('en'))
  })
})

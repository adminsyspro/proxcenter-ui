import { deDE, enUS, esES, frFR, koKR, zhCN, zhTW } from '@mui/material/locale'
import { deepmerge } from '@mui/utils'
import {
  deDE as gridDeDE,
  enUS as gridEnUS,
  esES as gridEsES,
  frFR as gridFrFR,
  koKR as gridKoKR,
  zhCN as gridZhCN,
  zhTW as gridZhTW,
} from '@mui/x-data-grid/locales'

import { defaultLocale, type Locale } from '@/i18n/config'

// Built-in texts of MUI components (table pagination, autocomplete, alerts,
// data grid menus) follow the UI language. Without this, every table that
// does not pass its own labels showed "Rows per page" and "1–10 of 42" in
// English whatever the locale.
const materialLocales: Record<Locale, object> = { en: enUS, fr: frFR, de: deDE, es: esES, ko: koKR, 'zh-CN': zhCN, 'zh-TW': zhTW }
const dataGridLocales: Record<Locale, object> = { en: gridEnUS, fr: gridFrFR, de: gridDeDE, es: gridEsES, ko: gridKoKR, 'zh-CN': gridZhCN, 'zh-TW': gridZhTW }

/** Theme fragment carrying MUI's own translations for a UI locale. */
export function muiLocaleTheme(locale: string | undefined): object {
  const key = (locale && locale in materialLocales ? locale : defaultLocale) as Locale

  return deepmerge(materialLocales[key], dataGridLocales[key])
}

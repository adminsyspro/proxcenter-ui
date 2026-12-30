import { describe, expect, it } from 'vitest'

import de from './de.json'
import en from './en.json'
import es from './es.json'
import fr from './fr.json'
import ko from './ko.json'
import zhCN from './zh-CN.json'
import zhTW from './zh-TW.json'

const locales: Record<string, any> = { en, fr, de, es, ko, 'zh-CN': zhCN, 'zh-TW': zhTW }

// VnetCreateDialog and lib/vdc/vnets.ts accept /^[a-z][a-z0-9-]{0,19}$/. The
// error used to quote an older 15-character pattern without dashes, so a
// tenant typing a valid "app-front" name was told dashes were refused.
describe('VNet name error states the rule the form enforces', () => {
  for (const [locale, messages] of Object.entries(locales)) {
    it(`${locale} gives the 20-character limit, not the old pattern`, () => {
      const text = messages.myVdc.errorInvalidName

      expect(text).toBeTypeOf('string')
      expect(text).toContain('20')
      expect(text).not.toContain('{0,14}')
    })
  }
})

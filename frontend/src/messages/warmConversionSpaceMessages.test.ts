import { describe, expect, it } from 'vitest'

import de from './de.json'
import en from './en.json'
import es from './es.json'
import fr from './fr.json'
import ko from './ko.json'
import zhCN from './zh-CN.json'
import zhTW from './zh-TW.json'

const locales: Record<string, any> = { en, fr, de, es, ko, 'zh-CN': zhCN, 'zh-TW': zhTW }

const KEYS: Record<string, string[]> = {
  warmPrereqSpace: [],
  warmPrereqSpaceShort: ['{dir}', '{free}', '{required}'],
  warmPrereqSpaceHint: ['{dir}'],
  warmPrereqRecheck: [],
  warmPrereqConversionReadySpace: ['{dir}', '{free}'],
}

describe('space for the guest conversion, in the 7 served locales', () => {
  for (const [locale, messages] of Object.entries(locales)) {
    it(`${locale} declares every key with its placeholders`, () => {
      for (const [key, placeholders] of Object.entries(KEYS)) {
        const value = messages?.inventoryPage?.esxiMigration?.[key]
        expect(value, `${locale}: ${key}`).toBeTypeOf('string')
        for (const p of placeholders) expect(value, `${locale}: ${key} ${p}`).toContain(p)
      }
    })
  }
})

import { describe, expect, it } from 'vitest'

import de from './de.json'
import en from './en.json'
import es from './es.json'
import fr from './fr.json'
import ko from './ko.json'
import zhCN from './zh-CN.json'
import zhTW from './zh-TW.json'

const locales: Record<string, any> = { en, fr, de, es, ko, 'zh-CN': zhCN, 'zh-TW': zhTW }

// The state page shown while the data keys cannot be loaded (roadmap#311).
describe('key unavailable page i18n across the 7 served locales', () => {
  for (const [locale, messages] of Object.entries(locales)) {
    it(`${locale} has the title, the body and the retry button`, () => {
      for (const key of ['title', 'body', 'retry', 'recover', 'recoverField', 'recoverConfirm', 'recovered', 'signIn', 'signInLink', 'invalid', 'failed', 'recoveredPending', 'tooMany', 'recoveredTitle', 'open', 'opening', 'kekReset']) {
        const value = messages.keyUnavailable?.[key]
        expect(value, `${locale}: keyUnavailable.${key}`).toBeTypeOf('string')
        expect((value as string).length).toBeGreaterThan(0)
        expect(value as string, `${locale}: em dash`).not.toContain('\u2014')
      }
    })
  }
})

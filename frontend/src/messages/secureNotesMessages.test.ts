import { describe, expect, it } from 'vitest'

import de from './de.json'
import en from './en.json'
import es from './es.json'
import fr from './fr.json'
import ko from './ko.json'
import zhCN from './zh-CN.json'
import zhTW from './zh-TW.json'

/* Issue #1596: the secure notes panel of the Notes tab, in the 7 served locales. */

const locales: Record<string, any> = { en, fr, de, es, ko, 'zh-CN': zhCN, 'zh-TW': zhTW }

const PLACEHOLDERS: Record<string, string[]> = {
  passphraseTooShort: ['{min}'],
  tooLong: ['{max}'],
}

const reference = Object.keys(en.inventory.secureNotes).sort()

describe('secure notes (#1596) i18n parity across the 7 served locales', () => {
  it.each(Object.keys(locales))('%s has every key, none empty', loc => {
    const block = locales[loc].inventory.secureNotes
    expect(Object.keys(block).sort()).toEqual(reference)
    for (const key of reference) expect(String(block[key]).trim()).not.toBe('')
  })

  it.each(Object.keys(locales))('%s keeps the placeholders', loc => {
    const block = locales[loc].inventory.secureNotes
    for (const [key, names] of Object.entries(PLACEHOLDERS)) {
      for (const name of names) expect(block[key]).toContain(name)
    }
  })
})

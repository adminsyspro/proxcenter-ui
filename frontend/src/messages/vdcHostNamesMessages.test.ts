import { describe, expect, it } from 'vitest'

import de from './de.json'
import en from './en.json'
import es from './es.json'
import fr from './fr.json'
import ko from './ko.json'
import zhCN from './zh-CN.json'
import zhTW from './zh-TW.json'

const locales: Record<string, any> = { en, fr, de, es, ko, 'zh-CN': zhCN, 'zh-TW': zhTW }

// What a vDC tenant reads where the provider reads a host name.
const requiredKeys = [
  'eventsPage.archive.unavailableVdc',
  'eventsPage.archive.searchVdc',
  'backups.coverage.addRefused.other_node_vdc',
]

function get(messages: any, path: string): unknown {
  return path.split('.').reduce((node, key) => (node ? node[key] : undefined), messages)
}

describe('vDC wording without host names, across the 7 served locales', () => {
  for (const [locale, messages] of Object.entries(locales)) {
    it(`${locale} declares every key, none with a host placeholder`, () => {
      for (const key of requiredKeys) {
        const text = get(messages, key)

        expect(text, `${locale}: ${key}`).toBeTypeOf('string')
        expect(text, `${locale}: ${key}`).not.toMatch(/\{nodes?\}/)
      }
    })
  }
})

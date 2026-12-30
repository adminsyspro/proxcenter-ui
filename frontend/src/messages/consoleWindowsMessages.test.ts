import { describe, expect, it } from 'vitest'

import de from './de.json'
import en from './en.json'
import es from './es.json'
import fr from './fr.json'
import ko from './ko.json'
import zhCN from './zh-CN.json'
import zhTW from './zh-TW.json'

const locales: Record<string, any> = { en, fr, de, es, ko, 'zh-CN': zhCN, 'zh-TW': zhTW }

// The console windows and their task bar entries label every control from
// these keys. A missing one would ship a tooltip that reads as the raw key path.
const requiredKeys = [
  'consoleWindows.bar',
  'consoleWindows.overview',
  'consoleWindows.minimize',
  'consoleWindows.maximize',
  'consoleWindows.restore',
  'consoleWindows.openInTab',
  'consoleWindows.close',
  'consoleWindows.reconnect',
  'consoleWindows.closeAll',
  'consoleWindows.demoScreen',
]

function get(messages: any, path: string): unknown {
  return path.split('.').reduce((node, key) => (node ? node[key] : undefined), messages)
}

describe('console windows i18n parity across the 7 served locales', () => {
  for (const [locale, messages] of Object.entries(locales)) {
    it(`${locale} declares every console window key with a non-empty value`, () => {
      for (const key of requiredKeys) {
        const value = get(messages, key)

        expect(value, `${locale}: ${key}`).toBeTypeOf('string')
        expect((value as string).trim().length, `${locale}: ${key} is empty`).toBeGreaterThan(0)
      }
    })

    it(`${locale} keeps maximize and restore distinguishable`, () => {
      expect(get(messages, 'consoleWindows.restore'), locale).not.toBe(get(messages, 'consoleWindows.maximize'))
    })
  }
})

import { describe, expect, it } from 'vitest'

import de from './de.json'
import en from './en.json'
import es from './es.json'
import fr from './fr.json'
import ko from './ko.json'
import zhCN from './zh-CN.json'
import zhTW from './zh-TW.json'

// The certificate window of a PVE/PBS connection (roadmap#226): every locale
// carries every key, with the same placeholders as English.
const locales: Record<string, any> = { en, fr, de, es, ko, 'zh-CN': zhCN, 'zh-TW': zhTW }
const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort()

describe('connectionTls messages', () => {
  const keys = Object.keys(en.connectionTls)

  it('has the keys the window and the lock use', () => {
    for (const k of ['title', 'titleNew', 'introNew', 'fingerprint', 'noteNameNotChecked', 'trustAndSave', 'lockOpenTooltip', 'lockClosedLabel']) {
      expect(keys).toContain(k)
    }
  })

  for (const [name, messages] of Object.entries(locales)) {
    it(`${name}: same keys and placeholders as English, nothing empty`, () => {
      const m = messages.connectionTls as Record<string, string>
      expect(Object.keys(m).sort()).toEqual([...keys].sort())
      for (const k of keys) {
        expect(m[k].trim(), `${name}.${k}`).not.toBe('')
        expect(placeholders(m[k]), `${name}.${k}`).toEqual(placeholders((en.connectionTls as Record<string, string>)[k]))
      }
    })
  }
})

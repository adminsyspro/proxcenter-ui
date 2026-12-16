import { describe, expect, it } from 'vitest'

import de from './de.json'
import en from './en.json'
import es from './es.json'
import fr from './fr.json'
import ko from './ko.json'
import zhCN from './zh-CN.json'
import zhTW from './zh-TW.json'

const locales: Record<string, any> = { en, fr, de, es, ko, 'zh-CN': zhCN, 'zh-TW': zhTW }

// Every reason code the cluster card can render (clusterBalance.ts) is an
// ICU plural on the guest count.
const reasonKeys = [
  'stallLocalDisks',
  'stallTooLarge',
  'stallSmallGain',
  'stallAffinity',
  'stallPlacement',
  'stallCooldown',
  'stallRecentStart',
  'stallNoLoad',
  'stallPinned',
  'stallStorageUnread',
  'stallTag',
  'stallGuestType',
  'stallOther'
]

const interpolated: Record<string, string[]> = {
  stallSummary: ['{nodes}', '{reasons}'],
  loadSpreadTooltip: ['{spread}', '{threshold}'],
  loadSpreadTooltipDomains: ['{spread}', '{threshold}', '{domains}']
}

describe('DRS load spread and stall i18n across the 7 served locales', () => {
  it('spells every stall reason as an ICU plural on count', () => {
    for (const [locale, messages] of Object.entries(locales)) {
      for (const key of reasonKeys) {
        const value: string = messages?.drsPage?.[key]

        expect(value, `${locale}: ${key}`).toBeTypeOf('string')
        expect(value, `${locale}: ${key} plural`).toMatch(/^\{count,\s*plural,.*other \{.*#.*\}\}$/)
      }
    }
  })

  it('keeps the placeholders the card fills in', () => {
    for (const [locale, messages] of Object.entries(locales)) {
      for (const [key, placeholders] of Object.entries(interpolated)) {
        const value: string = messages?.drsPage?.[key]

        expect(value, `${locale}: ${key}`).toBeTypeOf('string')
        for (const placeholder of placeholders) expect(value, `${locale}: ${key} ${placeholder}`).toContain(placeholder)
      }
    }
  })

  it('no longer ships the memory-only spread label', () => {
    for (const [locale, messages] of Object.entries(locales)) {
      expect(messages?.drsPage?.memorySpreadBetweenNodes, locale).toBeUndefined()
    }
  })
})

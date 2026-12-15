/**
 * The Emergency DR tab became one table with a summary line per plan, which it
 * opens and folds, and a menu for the plan actions. Every string those controls
 * render must exist in the 7 served locales, or the panic screen falls back to
 * raw key paths in the middle of a disaster.
 */

import { describe, expect, it } from 'vitest'

import de from './de.json'
import en from './en.json'
import es from './es.json'
import fr from './fr.json'
import ko from './ko.json'
import zhCN from './zh-CN.json'
import zhTW from './zh-TW.json'

const locales: Record<string, any> = { en, fr, de, es, ko, 'zh-CN': zhCN, 'zh-TW': zhTW }

const requiredKeys = [
  'siteRecovery.emergencyDR.colGuest',
  'siteRecovery.emergencyDR.colVmid',
  'siteRecovery.emergencyDR.replicasStarted',
  'siteRecovery.emergencyDR.oldestSyncHint',
  'siteRecovery.emergencyDR.oldestSyncHintStandalone',
  'siteRecovery.emergencyDR.planActions',
  'siteRecovery.emergencyDR.expandPlan',
  'siteRecovery.emergencyDR.collapsePlan',
]

function get(messages: any, path: string): unknown {
  return path.split('.').reduce((node, key) => (node ? node[key] : undefined), messages)
}

describe('Emergency DR single-table layout i18n parity across the 7 served locales', () => {
  for (const [locale, messages] of Object.entries(locales)) {
    it(`${locale} declares every key of the plan summary line and its menu`, () => {
      for (const key of requiredKeys) {
        const value = get(messages, key)

        expect(value, `${locale}: ${key}`).toBeTypeOf('string')
        expect((value as string).trim(), `${locale}: ${key}`).not.toBe('')
      }
    })

    it(`${locale} keeps both counters in the replicas started summary`, () => {
      const value = get(messages, 'siteRecovery.emergencyDR.replicasStarted') as string

      expect(value).toContain('{started}')
      expect(value).toContain('{total}')
    })
  }

  // The tab says 플랜 for a recovery plan everywhere else (planFailback,
  // planBusyForGuest...): the new strings must not switch to another word.
  it('ko names a plan with the same word as the rest of the Emergency DR tab', () => {
    for (const key of ['colGuest', 'planActions', 'oldestSyncHint']) {
      const value = get(ko, `siteRecovery.emergencyDR.${key}`) as string

      expect(value, key).toContain('플랜')
      expect(value, key).not.toContain('계획')
    }
  })
})

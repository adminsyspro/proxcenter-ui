import { describe, expect, it } from 'vitest'

import de from './de.json'
import en from './en.json'
import es from './es.json'
import fr from './fr.json'
import ko from './ko.json'
import zhCN from './zh-CN.json'
import zhTW from './zh-TW.json'

const locales = { en, fr, de, es, ko, 'zh-CN': zhCN, 'zh-TW': zhTW }

// Keys Site Recovery needs once containers are replicated like VMs
// (roadmap#9), plus the ones whose wording moved from "VM" to "guest".
const requiredKeys = [
  'createJob.ctUnsupportedMount',
  'createJob.guestsToggle',
  'createJob.tagsToggle',
  'createJob.tagGuestCount',
  'createJob.tagsSelectedSummary',
  'createJob.selectVMs',
  'createJob.searchVMs',
  'createJob.noVMs',
  'createJob.selectedCount',
  'createJob.vmUnsupportedDisk',
  'editJob.blocked.mount',
  'protection.perVmTitle',
  'protection.unnamedJob',
  'dashboard.protectedVms',
  'dashboard.unprotectedVms',
  'emergencyDR.guestCount',
  'emergencyDR.startingInBackground',
  'failover.testDescription',
  'failover.failoverDescription',
  'failover.failbackDescription',
  'plans.guests',
  'preflight.checks.target_pve_container',
  'preflight.checks.container_idmap',
  'preflight.checks.container_raw_mount',
  'preflight.checks.unreplicable_container',
]

function get(messages: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((node, key) => node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined, messages)
}

describe('Site Recovery container message parity', () => {
  for (const [locale, messages] of Object.entries(locales)) {
    it(`${locale} declares every container key, without an em-dash`, () => {
      for (const key of requiredKeys) {
        const value = get(messages.siteRecovery, key)
        expect(value, `${locale}: ${key}`).toBeTypeOf('string')
        expect(value, `${locale}: ${key}`).not.toBe('')
        expect(String(value), `${locale}: ${key}`).not.toContain(String.fromCodePoint(0x2014))
      }
    })
  }

  it('speaks of guests, not VMs, where a container is now listed too', () => {
    expect(get(en.siteRecovery, 'createJob.selectVMs')).toBe('Select guests')
    expect(get(en.siteRecovery, 'protection.perVmTitle')).toBe('Per-guest status')
    expect(get(en.siteRecovery, 'dashboard.protectedVms')).toBe('Protected guests')
    expect(get(en.siteRecovery, 'dashboard.unprotectedVms')).toBe('Unprotected guests')
    expect(get(en.siteRecovery, 'plans.guests')).toBe('Guests')
    for (const messages of Object.values(locales)) {
      expect(String(get(messages.siteRecovery, 'failover.failbackDescription'))).not.toMatch(/VM/)
    }
    expect(get(en.siteRecovery, 'createJob.ctUnsupportedMount')).toBe('This container has a bind or device mount point and cannot be replicated.')
  })

  // A guest count reads "1 guest", never "1 guests", wherever it is shown.
  it.each(['createJob.tagGuestCount', 'emergencyDR.guestCount'])('pluralises %s', key => {
    for (const messages of [en, fr, de, es]) {
      expect(String(get(messages.siteRecovery, key))).toMatch(/^\{count, plural, one \{# [^}]+\} other \{# [^}]+\}\}$/)
    }
  })
})

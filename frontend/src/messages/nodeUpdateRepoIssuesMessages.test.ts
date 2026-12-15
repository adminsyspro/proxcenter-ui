import { describe, expect, it } from 'vitest'

import de from './de.json'
import en from './en.json'
import es from './es.json'
import fr from './fr.json'
import ko from './ko.json'
import zhCN from './zh-CN.json'
import zhTW from './zh-TW.json'

const locales: Record<string, any> = { en, fr, de, es, ko, 'zh-CN': zhCN, 'zh-TW': zhTW }

const PLAIN_KEYS = ['repoEnterprisePve', 'repoParseErrorsDescription', 'repoUnreadableDescription']

describe('node update repository pre-flight i18n parity across the 7 served locales', () => {
  for (const [locale, messages] of Object.entries(locales)) {
    for (const key of PLAIN_KEYS) {
      it(`${locale} declares updates.${key}`, () => {
        const value = messages?.updates?.[key]

        expect(value, `${locale}: ${key}`).toBeTypeOf('string')
        expect(value!.length, `${locale}: ${key} must not be empty`).toBeGreaterThan(0)
      })
    }

    it(`${locale} declares updates.repoEnterpriseComponent with its {component} placeholder`, () => {
      const value = messages?.updates?.repoEnterpriseComponent

      expect(value, `${locale}: repoEnterpriseComponent`).toBeTypeOf('string')
      expect(value, `${locale}: {component} placeholder`).toContain('{component}')
    })

    // The whole point of the parse-error wording: tell the operator which
    // directory to clean up, since APT only reads .list and .sources there.
    it(`${locale} points repoParseErrorsDescription at the sources.list.d directory`, () => {
      const value = messages?.updates?.repoParseErrorsDescription as string

      expect(value, `${locale}: must name the directory`).toContain('/etc/apt/sources.list.d/')
      expect(value, `${locale}: must name the .sources extension`).toContain('.sources')
      expect(value, `${locale}: must name the .list extension`).toContain('.list')
    })

    // Issue #1366: the remedy for a file Proxmox VE cannot read is its mode,
    // and the reader is www-data, not root.
    it(`${locale} gives repoUnreadableDescription the www-data reader and the chmod remedy`, () => {
      const value = messages?.updates?.repoUnreadableDescription as string

      expect(value, `${locale}: must name the reader`).toContain('www-data')
      expect(value, `${locale}: must give the remedy`).toContain('chmod 644')
      expect(value, `${locale}: no ICU tag`).not.toMatch(/[<>]/)
    })
  }
})

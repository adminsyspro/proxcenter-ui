import { describe, it, expect } from 'vitest'

import en from './en.json'
import fr from './fr.json'
import de from './de.json'
import zhCN from './zh-CN.json'
import zhTW from './zh-TW.json'
import ko from './ko.json'
import es from './es.json'

type Messages = Record<string, any>

// Delete action of a backup row (issue #1495), plus the keys it reuses.
const BACKUP_KEYS = [
  'deleteBackupTitle',
  'deleteBackupLocation',
  'deleteBackupWarning',
  'deleteBackupAction',
  'deleteBackupProtected',
  'deleteBackupPending',
  'deleteSuccess',
  'protected',
  'verified',
  'notVerified',
]
const COMMON_KEYS = ['date', 'delete', 'cancel']
// Tooltips of the group verification icon.
const INVENTORY_KEYS = ['pbsAllVerified', 'pbsPartiallyVerified', 'pbsNotVerified']

const locales: Array<[string, Messages]> = [
  ['en', en as Messages],
  ['fr', fr as Messages],
  ['de', de as Messages],
  ['zh-CN', zhCN as Messages], ['zh-TW', zhTW as Messages],
  ['ko', ko as Messages],
  ['es', es as Messages],
]

describe('backup delete message keys', () => {
  for (const [name, messages] of locales) {
    it(`${name} defines every backup delete key`, () => {
      for (const key of BACKUP_KEYS) expect(messages.backups?.[key], `${name}.backups.${key}`).toBeTruthy()
      for (const key of COMMON_KEYS) expect(messages.common?.[key], `${name}.common.${key}`).toBeTruthy()
      for (const key of INVENTORY_KEYS) expect(messages.inventory?.[key], `${name}.inventory.${key}`).toBeTruthy()
    })
  }
})

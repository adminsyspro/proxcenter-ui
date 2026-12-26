import { describe, expect, it } from 'vitest'

import { credentialsResetNotice } from './credentialsNotice'

const LOCALES = ['en', 'fr', 'de', 'es', 'ko', 'zh-CN', 'zh-TW']
const t = (key: string, values?: Record<string, string>) => `${key}:${values?.user}`

describe('credentialsResetNotice', () => {
  it('says nothing when the account kept its credentials', () => {
    for (const answer of [undefined, null, {}, { credentials_reset: false, password_required: false }]) {
      expect(credentialsResetNotice(answer, 'a@x', t)).toBeNull()
    }
  })

  it('asks for a new password for a local account only', () => {
    expect(credentialsResetNotice({ credentials_reset: true, password_required: true }, 'a@x', t)).toBe('usersPage.credentialsResetPassword:a@x')
    expect(credentialsResetNotice({ credentials_reset: true, password_required: false }, 'a@x', t)).toBe('usersPage.credentialsResetSso:a@x')
  })

  it.each(LOCALES)('%s names the user in both notices', async locale => {
    const { usersPage } = (await import(`../../messages/${locale}.json`)).default
    for (const key of ['credentialsResetPassword', 'credentialsResetSso']) expect(usersPage[key]).toContain('{user}')
    for (const key of ['roleNeedsRight', 'providerJoinWarning']) expect(usersPage[key]).toBeTruthy()
  })
})

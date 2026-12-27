import { describe, expect, it } from 'vitest'

import { SSH_SECRET_RETYPE_CODE, secretRetypeBody } from './savedSecret'
import { secretRetypeText } from './secretRetypeText'

const t = (key: string) => key

describe('secretRetypeText', () => {
  it('names the secret to type again, and leaves every other answer to the caller', () => {
    expect(secretRetypeText(secretRetypeBody(), t)).toBe('common.secretRetypeRequired')
    expect(secretRetypeText(secretRetypeBody(SSH_SECRET_RETYPE_CODE), t)).toBe('common.sshSecretRetypeRequired')
    expect(secretRetypeText({ error: 'x' }, t)).toBeNull()
    expect(secretRetypeText(null, t)).toBeNull()
  })

  it.each(['en', 'fr', 'de', 'es', 'ko', 'zh-CN', 'zh-TW'])('%s has both texts', async locale => {
    const { common } = (await import(`../../messages/${locale}.json`)).default
    expect(common.secretRetypeRequired).toBeTruthy()
    expect(common.sshSecretRetypeRequired).toBeTruthy()
  })
})

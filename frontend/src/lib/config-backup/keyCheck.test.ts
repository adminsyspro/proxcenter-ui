import { createHmac } from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { setKeyring } from '@/lib/crypto/keyring/state'

import { installKeyCheck } from './http'

const check = (pepper: string) => createHmac('sha256', pepper).update('proxcenter-config-backup/key-check').digest('hex').slice(0, 16)

afterEach(() => {
  setKeyring(new Map(), undefined, undefined)
  vi.unstubAllEnvs()
})

// roadmap#311: the fingerprint follows the pepper of the API token hashes,
// which never rotates, so a backup still says whether its tokens work here.
describe('installKeyCheck', () => {
  it('is the fingerprint of the stored pepper, else of APP_SECRET', () => {
    vi.stubEnv('APP_SECRET', 'app-secret-pepper')
    expect(installKeyCheck()).toBe(check('app-secret-pepper'))
    setKeyring(new Map(), undefined, 'stored-pepper')
    expect(installKeyCheck()).toBe(check('stored-pepper'))
  })
})

/**
 * The frontend keyring against the migrated schema: unwraps the stored keys
 * with the install's KEK, serves them to decryptSecret, refreshes on a key it
 * does not know yet, and says which keys it holds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, truncate } from '../../../__tests__/setup/prisma-test'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))

const vectors = (await import('./testdata/kek-vectors.json')).default
const { loadKeyring, requestRefresh, activeKid, pepper, writeHeartbeat, keyringProcessId, keyringTick } = await import('./keyring')
const { keyringUnavailable, setKeyring, onKeyringAvailable } = await import('./state')
const { decryptSecret } = await import('../secret')
const { resolveKekProviders } = await import('./kek')

const DEK_ROW = { kid: vectors.kid, purpose: 'dek', wrapped: vectors.wrappedDek, kekRef: vectors.appsecretKekRef, state: 'active' }
const PEPPER_ROW = { kid: 'pepper', purpose: 'pepper', wrapped: vectors.wrappedPepper, kekRef: vectors.appsecretKekRef, state: 'active' }
/** A wrap no key-encrypting key opens: what a KMS that stopped answering looks like. */
const UNOPENABLE = 'AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA==.AAAA'

beforeEach(async () => {
  vi.stubEnv('APP_SECRET', vectors.appSecret)
  setKeyring(new Map(), undefined, undefined) // a process that holds no key yet
  await truncate(['encryption_keys', 'encryption_key_holders'])
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('frontend keyring', () => {
  it('reads a value sealed under a stored data key', async () => {
    await prismaTest.encryptionKey.create({ data: DEK_ROW })
    await loadKeyring()
    expect(activeKid()).toBe(vectors.kid)
    expect(decryptSecret(vectors.v2Ciphertext)).toBe(vectors.plaintext)
  })

  it('still reads legacy values with APP_SECRET', async () => {
    await loadKeyring()
    expect(decryptSecret(vectors.legacyCiphertext)).toBe(vectors.plaintext)
  })

  // roadmap#311 review C1: a value sealed late under a retired key (a process
  // that had not refreshed yet) still opens; nothing seals with that key.
  it('reads a retired key, never seals with it', async () => {
    await prismaTest.encryptionKey.create({ data: { ...DEK_ROW, state: 'retired' } })
    await loadKeyring()
    expect(activeKid()).toBeUndefined()
    expect(decryptSecret(vectors.v2Ciphertext)).toBe(vectors.plaintext)
  })

  it('refreshes on a key it does not know, then reads it', async () => {
    await loadKeyring()
    await prismaTest.encryptionKey.create({ data: DEK_ROW })
    expect(() => decryptSecret(vectors.v2Ciphertext)).toThrow(`unknown key ${vectors.kid}`)
    await requestRefresh()
    expect(decryptSecret(vectors.v2Ciphertext)).toBe(vectors.plaintext)
  })

  it('skips a key wrapped by another KEK without failing the others', async () => {
    await prismaTest.encryptionKey.create({ data: DEK_ROW })
    await prismaTest.encryptionKey.create({ data: { ...DEK_ROW, kid: '0f0f0f0f', state: 'retiring', kekRef: 'file:deadbeef' } })
    await loadKeyring()
    expect(decryptSecret(vectors.v2Ciphertext)).toBe(vectors.plaintext)
  })

  it('takes the stored pepper, else APP_SECRET', async () => {
    await loadKeyring()
    expect(pepper()).toBe(vectors.appSecret)
    await prismaTest.encryptionKey.create({ data: { kid: 'pepper', purpose: 'pepper', wrapped: vectors.wrappedPepper, kekRef: vectors.appsecretKekRef, state: 'active' } })
    await loadKeyring()
    expect(pepper()).toBe(vectors.pepper)
  })

  it('says which keys it holds, and that it writes the new format once a key is active', async () => {
    await prismaTest.encryptionKey.create({ data: DEK_ROW })
    await loadKeyring()
    await writeHeartbeat()
    const row = await prismaTest.encryptionKeyHolder.findUnique({ where: { processId: keyringProcessId() } })
    expect(row).toMatchObject({ role: 'frontend', kids: [vectors.kid], writesV2: true })
  })

  it('forgets processes not seen for a day', async () => {
    await prismaTest.encryptionKeyHolder.create({
      data: { processId: 'frontend:gone:boot', role: 'frontend', node: 'gone', kids: [], writesV2: false, seenAt: new Date(Date.now() - 25 * 3600_000) },
    })
    await loadKeyring()
    await writeHeartbeat()
    expect(await prismaTest.encryptionKeyHolder.count({ where: { processId: 'frontend:gone:boot' } })).toBe(0)
  })

  it('marks the keyring unavailable when the KEK cannot be read, and clears it once it can', async () => {
    vi.stubEnv('PROXCENTER_KEK_PROVIDER', 'file')
    vi.stubEnv('PROXCENTER_KEK_FILE', '/nonexistent/kek')
    await expect(loadKeyring()).rejects.toThrow()
    expect(keyringUnavailable()).toBe(true)
    vi.stubEnv('PROXCENTER_KEK_PROVIDER', 'appsecret')
    await loadKeyring()
    expect(keyringUnavailable()).toBe(false)
  })

  it('creates the keys of a new install, then uses the data key once it holds it', async () => {
    await loadKeyring()
    await keyringTick()
    expect(await prismaTest.encryptionKey.count({ where: { purpose: 'pepper' } })).toBe(1)
    const pending = await prismaTest.encryptionKey.findFirstOrThrow({ where: { purpose: 'dek' } })
    expect(pending.state).toBe('pending')
    await keyringTick()
    expect((await prismaTest.encryptionKey.findUniqueOrThrow({ where: { kid: pending.kid } })).state).toBe('active')
    expect(activeKid()).toBe(pending.kid)
    expect(pepper()).toBe(vectors.appSecret)
  })

  it('is unavailable when keys are stored but none opens', async () => {
    await prismaTest.encryptionKey.create({ data: { ...DEK_ROW, wrapped: UNOPENABLE } })
    await expect(loadKeyring()).rejects.toThrow(`active encryption keys cannot be unwrapped with the configured key-encrypting key: ${vectors.kid}`)
    expect(keyringUnavailable()).toBe(true)
    await prismaTest.encryptionKey.update({ where: { kid: vectors.kid }, data: { wrapped: vectors.wrappedDek } })
    await loadKeyring()
    expect(keyringUnavailable()).toBe(false)
  })

  it('keeps the keys it holds when the key-encrypting key stops answering', async () => {
    await prismaTest.encryptionKey.create({ data: DEK_ROW })
    await prismaTest.encryptionKey.create({ data: PEPPER_ROW })
    await loadKeyring()
    await prismaTest.encryptionKey.updateMany({ data: { wrapped: UNOPENABLE } })
    await loadKeyring()
    expect(keyringUnavailable()).toBe(false)
    expect(decryptSecret(vectors.v2Ciphertext)).toBe(vectors.plaintext)
    expect(pepper()).toBe(vectors.pepper)
  })

  it('is unavailable when the active key is wrapped by a key-encrypting key it is not configured for', async () => {
    await prismaTest.encryptionKey.create({ data: { ...DEK_ROW, kekRef: 'vault:transit/gone' } })
    await expect(loadKeyring()).rejects.toThrow(`active encryption keys cannot be unwrapped with the configured key-encrypting key: ${vectors.kid}`)
    expect(keyringUnavailable()).toBe(true)
  })

  it('is unavailable when the pepper cannot be opened, even with the data key', async () => {
    await prismaTest.encryptionKey.create({ data: DEK_ROW })
    await prismaTest.encryptionKey.create({ data: { ...PEPPER_ROW, wrapped: UNOPENABLE } })
    await expect(loadKeyring()).rejects.toThrow('pepper')
    expect(keyringUnavailable()).toBe(true)
  })

  it('tells its listeners when the keys become available again', async () => {
    const listener = vi.fn()
    onKeyringAvailable(listener)
    await prismaTest.encryptionKey.create({ data: { ...DEK_ROW, wrapped: UNOPENABLE } })
    await expect(loadKeyring()).rejects.toThrow()
    await loadKeyring().catch(() => undefined) // still unavailable: no call
    expect(listener).not.toHaveBeenCalled()
    await prismaTest.encryptionKey.update({ where: { kid: vectors.kid }, data: { wrapped: vectors.wrappedDek } })
    await loadKeyring()
    expect(listener).toHaveBeenCalledTimes(1)
    await loadKeyring() // available already: no second call
    expect(listener).toHaveBeenCalledTimes(1)
  })

  // roadmap#311 review I3: a refresh every 30 s asks the KMS only for keys
  // it does not hold from the same wrapping.
  it('asks the key-encrypting key only for keys it does not hold yet', async () => {
    await prismaTest.encryptionKey.create({ data: DEK_ROW })
    await prismaTest.encryptionKey.create({ data: PEPPER_ROW })
    const unwrap = vi.spyOn(resolveKekProviders().current, 'unwrap')
    await loadKeyring()
    await loadKeyring()
    await loadKeyring()
    expect(unwrap).toHaveBeenCalledTimes(2)
    unwrap.mockRestore()
  })

  // A retired key no configured KEK opens (retired before a KEK was lost) is
  // no problem to report every 30 s.
  it('stays quiet about a retired key it cannot open', async () => {
    await prismaTest.encryptionKey.create({ data: DEK_ROW })
    await prismaTest.encryptionKey.create({ data: { ...DEK_ROW, kid: '0f0f0f0f', state: 'retired', kekRef: 'vault:transit/gone' } })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await loadKeyring()
    expect([...warn.mock.calls, ...error.mock.calls].flat().join(' ')).not.toContain('0f0f0f0f')
    warn.mockRestore()
    error.mockRestore()
  })
})

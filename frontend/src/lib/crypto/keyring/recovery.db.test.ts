/**
 * Recovery key (roadmap#311): escrows every key of the install, those created
 * later included, and moves them to a new key-encrypting key once the
 * previous one is lost.
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema, truncate } from '../../../__tests__/setup/prisma-test'

const { auditMock } = vi.hoisted(() => ({ auditMock: vi.fn(async () => 'a1') }))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', () => ({ audit: auditMock }))

const vectors = (await import('./testdata/kek-vectors.json')).default
const { createRecoveryKey, recoverWithKey, RecoveryKeyExistsError, InvalidRecoveryKeyError } = await import('./recovery')
const { resolveKekProviders } = await import('./kek')
const { ensureKeys, promotePending } = await import('./bootstrap')
const { rotateDek } = await import('./rotate')
const { loadKeyring } = await import('./keyring')
const { activeKid, pepper } = await import('./state')
const { sealKekSettings, setStoredKek, storedKek } = await import('./kekSettings')

const ACTOR = { userId: 'admin-1', userEmail: 'admin@test.local' }

async function activeInstall(): Promise<string> {
  await ensureKeys()
  const kid = (await prismaTest.encryptionKey.findFirstOrThrow({ where: { purpose: 'dek' } })).kid
  await prismaTest.encryptionKeyHolder.create({ data: { processId: 'frontend:a:1', role: 'frontend', node: 'n', kids: [kid], kekRefs: [vectors.appsecretKekRef], writesV2: true, seenAt: new Date() } })
  await promotePending()
  return kid
}

beforeEach(async () => {
  vi.stubEnv('APP_SECRET', vectors.appSecret)
  auditMock.mockClear()
  await truncate(['encryption_keys', 'encryption_key_holders', 'encryption_key_usage'])
})

afterEach(async () => {
  vi.unstubAllEnvs()
  setStoredKek(undefined)
  await truncate(['encryption_kek_settings'])
})

describe('recovery key', () => {
  it('is shown once, in groups of four, and only one can exist', async () => {
    await activeInstall()
    const key = await createRecoveryKey(ACTOR)
    expect(key).toMatch(/^([A-Z2-7]{4}-)+[A-Z2-7]{1,4}$/)
    expect(JSON.stringify(await prismaTest.encryptionKey.findMany())).not.toContain(key.replace(/-/g, ''))
    await expect(createRecoveryKey(ACTOR)).rejects.toBeInstanceOf(RecoveryKeyExistsError)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'encryption.recovery_key' }))
  })

  it('escrows the keys created after it, and brings every key back under a new key-encrypting key', async () => {
    const first = await activeInstall()
    const key = await createRecoveryKey(ACTOR)
    const { kid: second } = await rotateDek(ACTOR)
    expect(await prismaTest.encryptionKey.count({ where: { purpose: 'recovery' } })).toBe(3) // first, pepper, second

    // APP_SECRET is lost; the install moves to a key file with the recovery key.
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'kek-')), 'kek')
    writeFileSync(file, vectors.fileKekHex, { mode: 0o600 })
    vi.unstubAllEnvs()
    vi.stubEnv('PROXCENTER_KEK_PROVIDER', 'file')
    vi.stubEnv('PROXCENTER_KEK_FILE', file)
    expect(await recoverWithKey(key.toLowerCase(), ACTOR)).toEqual({ moved: 3, kekReset: false })

    await loadKeyring()
    expect(activeKid()).toBe(first)
    expect(pepper()).toBe(vectors.appSecret)
    const rows = await prismaTest.encryptionKey.findMany({ where: { kid: { in: [first, second, 'pepper'] } } })
    expect(rows.every(r => r.kekRef === vectors.fileKekRef)).toBe(true)
  })

  it('refuses a key that opens nothing, changing nothing', async () => {
    await activeInstall()
    await createRecoveryKey(ACTOR)
    const before = await prismaTest.encryptionKey.findMany({ orderBy: { kid: 'asc' } })
    await expect(recoverWithKey('AAAA-BBBB', ACTOR)).rejects.toBeInstanceOf(InvalidRecoveryKeyError)
    await expect(recoverWithKey('A'.repeat(154), ACTOR)).rejects.toBeInstanceOf(InvalidRecoveryKeyError)
    expect(await prismaTest.encryptionKey.findMany({ orderBy: { kid: 'asc' } })).toEqual(before)
  })

  // roadmap#311 review I9: a recovery key that leaked is replaced; the old
  // one then opens nothing.
  it('replaces the recovery key: the previous one stops working, the new one brings the keys back', async () => {
    await activeInstall()
    const old = await createRecoveryKey(ACTOR)
    const fresh = await createRecoveryKey(ACTOR, { replace: true })
    expect(fresh).not.toBe(old)
    expect(await prismaTest.encryptionKey.count({ where: { purpose: 'recovery' } })).toBe(2) // the data key and the pepper
    await expect(recoverWithKey(old, ACTOR)).rejects.toBeInstanceOf(InvalidRecoveryKeyError)
    expect(await recoverWithKey(fresh, ACTOR)).toEqual({ moved: 2, kekReset: false })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'encryption.recovery_key', details: { replaced: true } }))
  })

  // Found in the lab test of roadmap#311: a data key retired under a Vault
  // KEK no longer configured made every creation or replacement fail.
  it('leaves out a retired key no configured key-encrypting key opens', async () => {
    const kid = await activeInstall()
    await prismaTest.encryptionKey.create({ data: { kid: 'e2e0e2e0', purpose: 'dek', state: 'retired', wrapped: 'opaque', kekRef: 'vault:transit/gone' } })
    const key = await createRecoveryKey(ACTOR)
    const escrowed = (await prismaTest.encryptionKey.findMany({ where: { purpose: 'recovery' }, orderBy: { kid: 'asc' } })).map(r => r.kid)
    expect(escrowed).toEqual([`rec-${kid}`, 'rec-pepper'])
    expect(await recoverWithKey(key, ACTOR)).toEqual({ moved: 2, kekReset: false })
  })

  it('refuses, naming the key, when a key in use cannot be opened', async () => {
    await activeInstall()
    await prismaTest.encryptionKey.create({ data: { kid: 'p3nd1ng0', purpose: 'dek', state: 'pending', wrapped: 'opaque', kekRef: 'vault:transit/gone' } })
    await expect(createRecoveryKey(ACTOR)).rejects.toThrow('key p3nd1ng0 is wrapped by vault:transit/gone')
    expect(await prismaTest.encryptionKey.count({ where: { purpose: { in: ['recovery', 'recovery-public'] } } })).toBe(0)
  })

  // roadmap#311 review I5: the keys never move under a key-encrypting key
  // that does not give them back.
  it('goes back to the installation configuration when the KMS set from the settings card is lost', async () => {
    await activeInstall()
    const key = await createRecoveryKey(ACTOR)
    // The card set a KMS that no longer answers (closed port): the keys
    // cannot move back under it, the installation's own KEK takes over.
    const lost = { PROXCENTER_KEK_PROVIDER: 'ovh', PROXCENTER_KEK_OVH_ENDPOINT: 'http://127.0.0.1:1', PROXCENTER_KEK_OVH_OKMS_ID: 'o', PROXCENTER_KEK_OVH_KEY_ID: 'k', PROXCENTER_KEK_OVH_TOKEN: 't' }
    const record = { current: lost, previous: null }
    await prismaTest.encryptionKekSettings.create({ data: { id: 'kek', sealed: sealKekSettings(vectors.appSecret, record) } })
    setStoredKek(record)
    await prismaTest.encryptionKey.updateMany({ where: { purpose: { in: ['dek', 'pepper'] } }, data: { kekRef: 'ovh:o/k', wrapped: 'lost' } })

    expect(await recoverWithKey(key, ACTOR)).toEqual({ moved: 2, kekReset: true })
    expect(await prismaTest.encryptionKekSettings.count()).toBe(0)
    expect(storedKek()).toBeUndefined()
    expect(await prismaTest.encryptionKey.count({ where: { purpose: { in: ['dek', 'pepper'] }, kekRef: vectors.appsecretKekRef } })).toBe(2)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'encryption.recovery_key', details: expect.objectContaining({ to: vectors.appsecretKekRef, kekReset: 'ovh:o/k' }) }))
  })

  it('refuses to move the keys under a key-encrypting key that does not give them back', async () => {
    await activeInstall()
    const key = await createRecoveryKey(ACTOR)
    const before = await prismaTest.encryptionKey.findMany({ orderBy: { kid: 'asc' } })
    const unwrap = vi.spyOn(resolveKekProviders().current, 'unwrap').mockResolvedValue(Buffer.alloc(32))
    await expect(recoverWithKey(key, ACTOR)).rejects.toThrow('does not give the keys back')
    unwrap.mockRestore()
    expect(await prismaTest.encryptionKey.findMany({ orderBy: { kid: 'asc' } })).toEqual(before)
  })
})

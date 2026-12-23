/**
 * The key-encrypting key set from the settings card (roadmap#311), against the
 * migrated schema and a fake OVHcloud KMS that follows the documented API (its
 * "ciphertext" is the base64 plaintext reversed).
 */
import { createServer, type Server } from 'node:http'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema, truncate } from '../../../__tests__/setup/prisma-test'

const { auditMock } = vi.hoisted(() => ({ auditMock: vi.fn(async () => 'a1') }))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', () => ({ audit: auditMock }))
// An Enterprise install: the keys may move under an external KMS (key_management).
vi.mock('@/lib/auth/requireEnterprise', () => ({ hasServerFeature: async () => true }))

const vectors = (await import('./testdata/kek-vectors.json')).default
const { setKekFromCard, settleKekChange, loadStoredKek, KekChangeInProgressError, RecoveryKeyRequiredError, KekTestFailedError } = await import('./kekSettingsStore')
const { setStoredKek, storedKek, KekSettingsError } = await import('./kekSettings')
const { ensureKeys, promotePending } = await import('./bootstrap')
const { rewrapIfReady, keyringStatus } = await import('./rotate')
const { resolveKekProviders } = await import('./kek')
const { loadKeyring } = await import('./keyring')
const { activeKid } = await import('./state')

const ACTOR = { userId: 'admin-1', userEmail: 'admin@test.local' }
const rev = (s: string) => [...s].reverse().join('')

let srv: Server
let endpoint = ''
let broken = false

beforeAll(async () => {
  srv = createServer((req, res) => {
    let raw = ''
    req.on('data', c => (raw += c))
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json')
      if (req.headers.authorization !== 'Bearer pat-1') { res.statusCode = 401; return res.end('{}') }
      const body = JSON.parse(raw || '{}')
      if (req.url?.endsWith('/encrypt')) return res.end(JSON.stringify({ ciphertext: rev(body.plaintext) }))
      if (req.url?.endsWith('/decrypt')) return res.end(JSON.stringify({ plaintext: broken ? Buffer.alloc(32).toString('base64') : rev(body.ciphertext) }))
      res.statusCode = 404
      res.end('{}')
    })
  })
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
  endpoint = `http://127.0.0.1:${(srv.address() as { port: number }).port}`
})

afterAll(async () => {
  await new Promise(r => srv.close(r))
})

const ovh = (token = 'pat-1') => ({
  PROXCENTER_KEK_OVH_ENDPOINT: endpoint, PROXCENTER_KEK_OVH_OKMS_ID: 'okms-1', PROXCENTER_KEK_OVH_KEY_ID: 'key-1', PROXCENTER_KEK_OVH_TOKEN: token,
})
const OVH_REF = 'ovh:okms-1/key-1'

async function holder(processId: string, kekRefs: string[]) {
  const kids = (await prismaTest.encryptionKey.findMany({ where: { purpose: 'dek' } })).map(k => k.kid)
  await prismaTest.encryptionKeyHolder.upsert({
    where: { processId },
    create: { processId, role: 'frontend', node: 'n', kids, kekRefs, writesV2: true, seenAt: new Date() },
    update: { kids, kekRefs, seenAt: new Date() },
  })
}

async function recoveryKey() {
  await prismaTest.encryptionKey.create({ data: { kid: 'recovery-public', purpose: 'recovery-public', wrapped: 'pub', kekRef: 'recovery:v1', state: 'escrow' } })
}

/** An install whose first data key is active, under APP_SECRET. */
async function activeInstall() {
  await ensureKeys()
  await holder('frontend:a:1', [vectors.appsecretKekRef])
  await promotePending()
}

/** Every live process can use the new key-encrypting key: the keys move, then the change settles. */
async function moveKeys() {
  await holder('frontend:a:1', resolveKekProviders().all.map(p => p.ref))
  await rewrapIfReady(ACTOR)
  return settleKekChange()
}

beforeEach(async () => {
  vi.stubEnv('APP_SECRET', vectors.appSecret)
  broken = false
  auditMock.mockClear()
  setStoredKek(undefined)
  await truncate(['encryption_keys', 'encryption_key_holders', 'encryption_key_usage', 'encryption_kek_settings'])
})

afterEach(async () => {
  setStoredKek(undefined)
  vi.unstubAllEnvs()
  // Other files load the keyring from the same schema.
  await truncate(['encryption_kek_settings'])
})

describe('setKekFromCard', () => {
  it('asks for a recovery key before a KMS holds the key-encrypting key, and stores nothing', async () => {
    await activeInstall()
    await expect(setKekFromCard({ kind: 'ovh', settings: ovh() }, ACTOR)).rejects.toBeInstanceOf(RecoveryKeyRequiredError)
    expect(await prismaTest.encryptionKekSettings.count()).toBe(0)
  })

  it('refuses a KMS that does not give a test key back, and stores nothing', async () => {
    await activeInstall()
    await recoveryKey()
    broken = true
    await expect(setKekFromCard({ kind: 'ovh', settings: ovh() }, ACTOR)).rejects.toBeInstanceOf(KekTestFailedError)
    await expect(setKekFromCard({ kind: 'ovh', settings: ovh('wrong') }, ACTOR)).rejects.toThrow('ovh kms: HTTP 401')
    expect(await prismaTest.encryptionKekSettings.count()).toBe(0)
  })

  it('refuses a missing setting before calling the KMS', async () => {
    await expect(setKekFromCard({ kind: 'ovh', settings: { ...ovh(), PROXCENTER_KEK_OVH_KEY_ID: '' } }, ACTOR)).rejects.toBeInstanceOf(KekSettingsError)
  })

  it('moves the keys under the KMS, sealed settings in the database, then forgets the key it left', async () => {
    await activeInstall()
    await recoveryKey()
    expect(await setKekFromCard({ kind: 'ovh', settings: ovh() }, ACTOR)).toEqual({ ref: OVH_REF, changed: true })
    const row = await prismaTest.encryptionKekSettings.findUniqueOrThrow({ where: { id: 'kek' } })
    expect(row.sealed).not.toContain('pat-1')
    expect(row.updatedBy).toBe('admin-1')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'encryption.set_kek', details: { from: vectors.appsecretKekRef, to: OVH_REF, source: 'settings' } }))

    // Every process reads it at its next refresh.
    setStoredKek(undefined)
    await loadStoredKek()
    expect(storedKek()).toEqual({ current: { PROXCENTER_KEK_PROVIDER: 'ovh', ...ovh() }, previous: 'base' })
    expect(await moveKeys()).toBe(true)
    expect(await prismaTest.encryptionKey.findMany({ where: { purpose: { in: ['dek', 'pepper'] } }, select: { kekRef: true } })).toEqual([{ kekRef: OVH_REF }, { kekRef: OVH_REF }])
    expect(storedKek()?.previous).toBeNull()
    // The change settled by itself still names who made it.
    expect((await prismaTest.encryptionKekSettings.findUniqueOrThrow({ where: { id: 'kek' } })).updatedBy).toBe('admin-1')

    // A new process reads its keys through the KMS.
    setStoredKek(undefined)
    await loadKeyring()
    expect(activeKid()).toBe((await prismaTest.encryptionKey.findFirstOrThrow({ where: { purpose: 'dek', state: 'active' } })).kid)
  })

  it('tells the card where the key-encrypting key is set, the keys left to move, and never the credential', async () => {
    await activeInstall()
    await recoveryKey()
    expect(await keyringStatus()).toMatchObject({ provider: { source: 'config' }, kekForm: null, kekChange: null })
    await setKekFromCard({ kind: 'ovh', settings: ovh() }, ACTOR)
    const status = await keyringStatus()
    expect(status).toMatchObject({
      provider: { kind: 'ovh', ref: OVH_REF, source: 'settings' },
      kekForm: { kind: 'ovh', fields: { PROXCENTER_KEK_OVH_KEY_ID: 'key-1' }, secretsSet: ['PROXCENTER_KEK_OVH_TOKEN'] },
      kekChange: { pending: 2 },
    })
    expect(JSON.stringify(status)).not.toContain('pat-1')
    await moveKeys()
    expect((await keyringStatus()).kekChange).toBeNull()
  })

  it('refuses another change while keys are still under the one it left', async () => {
    await activeInstall()
    await recoveryKey()
    await setKekFromCard({ kind: 'ovh', settings: ovh() }, ACTOR)
    await expect(setKekFromCard({ kind: 'config' }, ACTOR)).rejects.toBeInstanceOf(KekChangeInProgressError)
  })

  it('keeps the stored credential when the field comes back empty, and moves nothing for the same key', async () => {
    await activeInstall()
    await recoveryKey()
    await setKekFromCard({ kind: 'ovh', settings: ovh() }, ACTOR)
    await moveKeys()
    expect(await setKekFromCard({ kind: 'ovh', settings: { ...ovh(), PROXCENTER_KEK_OVH_TOKEN: '' } }, ACTOR)).toEqual({ ref: OVH_REF, changed: false })
    expect(storedKek()).toEqual({ current: { PROXCENTER_KEK_PROVIDER: 'ovh', ...ovh() }, previous: null })
  })

  it('goes back to the installation configuration, then leaves no record', async () => {
    await activeInstall()
    await recoveryKey()
    await setKekFromCard({ kind: 'ovh', settings: ovh() }, ACTOR)
    await moveKeys()
    expect(await setKekFromCard({ kind: 'config' }, ACTOR)).toEqual({ ref: vectors.appsecretKekRef, changed: true })
    expect(storedKek()).toEqual({ current: null, previous: { PROXCENTER_KEK_PROVIDER: 'ovh', ...ovh() } })
    expect(await moveKeys()).toBe(true)
    expect(await prismaTest.encryptionKekSettings.count()).toBe(0)
    expect(await prismaTest.encryptionKey.count({ where: { purpose: { in: ['dek', 'pepper'] }, kekRef: vectors.appsecretKekRef } })).toBe(2)
  })

  it('does not read the settings with another APP_SECRET', async () => {
    await activeInstall()
    await recoveryKey()
    await setKekFromCard({ kind: 'ovh', settings: ovh() }, ACTOR)
    vi.stubEnv('APP_SECRET', 'another-secret')
    await expect(loadStoredKek()).rejects.toThrow('cannot be read with this APP_SECRET')
  })
})

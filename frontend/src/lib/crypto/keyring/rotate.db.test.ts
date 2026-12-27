/**
 * Rotation of the data key, retirement of the old one and change of the
 * key-encrypting key (roadmap#311), against the migrated schema.
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema, truncate } from '../../../__tests__/setup/prisma-test'

const { auditMock, licence } = vi.hoisted(() => ({ auditMock: vi.fn(async () => 'a1'), licence: { kms: true } }))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', () => ({ audit: auditMock }))
vi.mock('@/lib/auth/requireEnterprise', () => ({ hasServerFeature: async (id: string) => id === 'key_management' && licence.kms }))

const vectors = (await import('./testdata/kek-vectors.json')).default
const { rotateDek, retireIfUnused, rewrapIfReady, keyringStatus, RotationInProgressError } = await import('./rotate')
const { ensureKeys, promotePending } = await import('./bootstrap')
const { loadKeyring } = await import('./keyring')
const { resolveKekProviders } = await import('./kek')
const { activeKid, pepper } = await import('./state')

const ACTOR = { userId: 'admin-1', userEmail: 'admin@test.local' }

async function holder(processId: string, kids: string[], kekRefs: string[], ageMs = 0) {
  await prismaTest.encryptionKeyHolder.upsert({
    where: { processId },
    create: { processId, role: processId.split(':')[0], node: 'n', kids, kekRefs, writesV2: true, seenAt: new Date(Date.now() - ageMs) },
    update: { kids, kekRefs, seenAt: new Date(Date.now() - ageMs) },
  })
}

async function usage(side: string, kid: string, remaining: number, checkedAt = new Date()) {
  await prismaTest.encryptionKeyUsage.upsert({
    where: { side_kid: { side, kid } },
    create: { side, kid, remaining, checkedAt },
    update: { remaining, checkedAt },
  })
}

/** An install whose first data key is active. */
async function activeInstall(): Promise<string> {
  await ensureKeys()
  const kid = (await prismaTest.encryptionKey.findFirstOrThrow({ where: { purpose: 'dek' } })).kid
  await holder('frontend:a:1', [kid], [vectors.appsecretKekRef])
  await promotePending()
  return kid
}

beforeEach(async () => {
  vi.stubEnv('APP_SECRET', vectors.appSecret)
  auditMock.mockClear()
  await truncate(['encryption_keys', 'encryption_key_holders', 'encryption_key_usage'])
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('rotateDek', () => {
  it('creates a waiting data key, audited, and refuses a second one while it waits', async () => {
    await activeInstall()
    const { kid } = await rotateDek(ACTOR)
    expect((await prismaTest.encryptionKey.findUniqueOrThrow({ where: { kid } })).state).toBe('pending')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'encryption.rotate_dek', resourceId: kid, userId: ACTOR.userId }))
    await expect(rotateDek(ACTOR)).rejects.toBeInstanceOf(RotationInProgressError)
  })

  it('refuses a new rotation while the previous key still retires', async () => {
    const old = await activeInstall()
    const { kid: next } = await rotateDek(ACTOR)
    await holder('frontend:a:1', [old, next], [vectors.appsecretKekRef])
    await promotePending()
    expect((await prismaTest.encryptionKey.findUniqueOrThrow({ where: { kid: old } })).state).toBe('retiring')
    await expect(rotateDek(ACTOR)).rejects.toBeInstanceOf(RotationInProgressError)
  })
})

describe('retireIfUnused', () => {
  async function rotated(): Promise<{ old: string; next: string }> {
    const old = await activeInstall()
    const { kid: next } = await rotateDek(ACTOR)
    await holder('frontend:a:1', [old, next], [vectors.appsecretKekRef])
    await promotePending()
    return { old, next }
  }

  it('retires the old key once both sides report nothing left under it', async () => {
    const { old } = await rotated()
    await holder('orchestrator:a:1', [], [vectors.appsecretKekRef])
    await usage('frontend', old, 0)
    await usage('orchestrator', old, 0)
    expect(await retireIfUnused()).toEqual([old])
    expect((await prismaTest.encryptionKey.findUniqueOrThrow({ where: { kid: old } })).state).toBe('retired')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'encryption.retire_dek', resourceId: old }))
  })

  it('keeps it while values are left, or while a side has not counted since the rotation', async () => {
    const { old } = await rotated()
    await holder('orchestrator:a:1', [], [vectors.appsecretKekRef])
    await usage('frontend', old, 3)
    await usage('orchestrator', old, 0)
    expect(await retireIfUnused()).toEqual([])
    await usage('frontend', old, 0, new Date(Date.now() - 3_600_000))
    expect(await retireIfUnused()).toEqual([])
  })

  // roadmap#311 review C1: a process that has not refreshed yet may still
  // seal under the old key after it retires. The key stays stored and
  // escrowed, read-only, so such a value still opens and moves on.
  it('keeps the retired key and its recovery escrow', async () => {
    const { old } = await rotated()
    await prismaTest.encryptionKey.create({ data: { kid: `rec-${old}`, purpose: 'recovery', wrapped: 'escrowed', kekRef: 'recovery:v1', state: 'escrow' } })
    await usage('frontend', old, 0)
    expect(await retireIfUnused()).toEqual([old])
    const row = await prismaTest.encryptionKey.findUniqueOrThrow({ where: { kid: old } })
    expect(row.state).toBe('retired')
    expect(row.wrapped.length).toBeGreaterThan(0)
    expect(await prismaTest.encryptionKey.count({ where: { kid: `rec-${old}` } })).toBe(1)
  })

  it('does not wait for an orchestrator that an install without one never runs', async () => {
    const { old } = await rotated()
    await usage('frontend', old, 0)
    expect(await retireIfUnused()).toEqual([old])
  })
})

describe('rewrapIfReady', () => {
  function kekFile(): string {
    const p = path.join(mkdtempSync(path.join(tmpdir(), 'kek-')), 'kek')
    writeFileSync(p, vectors.fileKekHex, { mode: 0o600 })
    return p
  }

  function useFileWithPrevious(file: string) {
    vi.stubEnv('PROXCENTER_KEK_PROVIDER', 'file')
    vi.stubEnv('PROXCENTER_KEK_FILE', file)
    vi.stubEnv('PROXCENTER_KEK_PREVIOUS_PROVIDER', 'appsecret')
  }

  it('moves every key to the new key-encrypting key once every live process can use it', async () => {
    const kid = await activeInstall()
    const file = kekFile()
    useFileWithPrevious(file)
    await holder('frontend:a:1', [kid], [vectors.fileKekRef, vectors.appsecretKekRef])
    await holder('orchestrator:a:1', [kid], [vectors.appsecretKekRef])
    expect(await rewrapIfReady(ACTOR)).toBe(0)

    await holder('orchestrator:a:1', [kid], [vectors.fileKekRef, vectors.appsecretKekRef])
    expect(await rewrapIfReady(ACTOR)).toBe(2) // the data key and the pepper
    const rows = await prismaTest.encryptionKey.findMany()
    expect(rows.every(r => r.kekRef === vectors.fileKekRef)).toBe(true)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'encryption.change_kek', details: expect.objectContaining({ from: [vectors.appsecretKekRef], to: vectors.fileKekRef }) }))

    // A process configured with the file alone, APP_SECRET gone, reads everything.
    vi.unstubAllEnvs()
    vi.stubEnv('PROXCENTER_KEK_PROVIDER', 'file')
    vi.stubEnv('PROXCENTER_KEK_FILE', file)
    await loadKeyring()
    expect(activeKid()).toBe(kid)
    expect(pepper()).toBe(vectors.appSecret)
  })
})

// roadmap#311 review I5: the keys move only under a key-encrypting key that
// gives them back, and under a KMS only once a recovery key escrows them.
describe('rewrapIfReady safeguards', () => {
  /** A Vault KEK whose calls are simulated: wrap reverses, unwrap reverses back. */
  function useVaultWithPrevious() {
    vi.stubEnv('PROXCENTER_KEK_PROVIDER', 'vault')
    vi.stubEnv('PROXCENTER_KEK_VAULT_ADDR', 'http://127.0.0.1:9')
    vi.stubEnv('PROXCENTER_KEK_VAULT_KEY', 'pxc-kek')
    vi.stubEnv('PROXCENTER_KEK_VAULT_ROLE_ID', 'role-1')
    vi.stubEnv('PROXCENTER_KEK_VAULT_SECRET_ID', 'secret-1')
    vi.stubEnv('PROXCENTER_KEK_PREVIOUS_PROVIDER', 'appsecret')
    const { current } = resolveKekProviders()
    const rev = (b: Buffer) => Buffer.from([...b].reverse())
    vi.spyOn(current, 'wrap').mockImplementation(async plain => `vault:v1:${rev(plain).toString('base64')}`)
    vi.spyOn(current, 'unwrap').mockImplementation(async wrapped => rev(Buffer.from(wrapped.slice(9), 'base64')))
    return current
  }

  it('waits for a recovery key before moving the keys under a KMS', async () => {
    const kid = await activeInstall()
    const current = useVaultWithPrevious()
    await prismaTest.encryptionKeyHolder.deleteMany()
    await holder('frontend:a:1', [kid], [current.ref, vectors.appsecretKekRef])
    expect(await rewrapIfReady(ACTOR)).toBe(0)
    expect((await keyringStatus()).rewrapBlocked).toBe('recovery_key_required')
    await prismaTest.encryptionKey.create({ data: { kid: 'recovery-public', purpose: 'recovery-public', wrapped: 'pub', kekRef: 'recovery:v1', state: 'escrow' } })
    expect(await rewrapIfReady(ACTOR)).toBe(2)
    expect((await keyringStatus()).rewrapBlocked).toBeNull()
  })

  it('says when the first data key of a cluster comes into use, and nothing on a single server', async () => {
    await ensureKeys()
    expect((await keyringStatus()).firstKeyFrom).toBeNull()
    vi.stubEnv('HA_ENABLED', 'true')
    const { createdAt } = await prismaTest.encryptionKey.findFirstOrThrow({ where: { state: 'pending' } })
    expect((await keyringStatus()).firstKeyFrom?.getTime()).toBe(createdAt.getTime() + 24 * 3600_000)
    await prismaTest.encryptionKey.updateMany({ where: { state: 'pending' }, data: { createdAt: new Date(Date.now() - 25 * 3600_000) } })
    expect((await keyringStatus()).firstKeyFrom).toBeNull()
  })

  // An external KMS is Enterprise (key_management), declared in kek.env or set
  // from the card: without the licence the keys stay readable under the
  // previous key-encrypting key, and move once the licence is there.
  it('waits for the Enterprise licence before moving the keys under a KMS', async () => {
    const kid = await activeInstall()
    const current = useVaultWithPrevious()
    await prismaTest.encryptionKey.create({ data: { kid: 'recovery-public', purpose: 'recovery-public', wrapped: 'pub', kekRef: 'recovery:v1', state: 'escrow' } })
    await prismaTest.encryptionKeyHolder.deleteMany()
    await holder('frontend:a:1', [kid], [current.ref, vectors.appsecretKekRef])
    licence.kms = false
    try {
      expect(await rewrapIfReady(ACTOR)).toBe(0)
      expect((await keyringStatus()).rewrapBlocked).toBe('license_required')
      const rows = await prismaTest.encryptionKey.findMany({ where: { purpose: { in: ['dek', 'pepper'] } } })
      expect(rows.every(r => r.kekRef === vectors.appsecretKekRef)).toBe(true)
    } finally {
      licence.kms = true
    }
    expect(await rewrapIfReady(ACTOR)).toBe(2)
    expect((await keyringStatus()).rewrapBlocked).toBeNull()
  })

  it('never moves the keys under a key-encrypting key that does not give them back', async () => {
    const kid = await activeInstall()
    const current = useVaultWithPrevious()
    vi.mocked(current.unwrap).mockResolvedValue(Buffer.alloc(32)) // an encrypt-only policy, a wrong format
    await prismaTest.encryptionKey.create({ data: { kid: 'recovery-public', purpose: 'recovery-public', wrapped: 'pub', kekRef: 'recovery:v1', state: 'escrow' } })
    await prismaTest.encryptionKeyHolder.deleteMany()
    await holder('frontend:a:1', [kid], [current.ref, vectors.appsecretKekRef])
    expect(await rewrapIfReady(ACTOR)).toBe(0)
    const rows = await prismaTest.encryptionKey.findMany({ where: { purpose: { in: ['dek', 'pepper'] } } })
    expect(rows.every(r => r.kekRef === vectors.appsecretKekRef)).toBe(true)
  })
})

describe('rewrapIfReady with a retired key', () => {
  it('moves the retired keys too, so a late value under one still opens after the change', async () => {
    const old = await activeInstall()
    const { kid: next } = await rotateDek(ACTOR)
    await holder('frontend:a:1', [old, next], [vectors.appsecretKekRef])
    await promotePending()
    await usage('frontend', old, 0)
    await retireIfUnused()
    const p = path.join(mkdtempSync(path.join(tmpdir(), 'kek-')), 'kek')
    writeFileSync(p, vectors.fileKekHex, { mode: 0o600 })
    vi.stubEnv('PROXCENTER_KEK_PROVIDER', 'file')
    vi.stubEnv('PROXCENTER_KEK_FILE', p)
    vi.stubEnv('PROXCENTER_KEK_PREVIOUS_PROVIDER', 'appsecret')
    await prismaTest.encryptionKeyHolder.deleteMany()
    await holder('frontend:a:1', [], [vectors.fileKekRef, vectors.appsecretKekRef])
    expect(await rewrapIfReady(ACTOR)).toBe(3) // retired and active data keys, and the pepper
    expect((await prismaTest.encryptionKey.findUniqueOrThrow({ where: { kid: old } })).kekRef).toBe(vectors.fileKekRef)
  })
})

describe('keyringStatus', () => {
  it('describes the provider, the keys and what is left, never a wrapped value', async () => {
    const kid = await activeInstall()
    await usage('frontend', 'legacy', 4)
    const status = await keyringStatus()
    expect(status).toMatchObject({ provider: { kind: 'appsecret', ref: vectors.appsecretKekRef }, activeKid: kid, remaining: { legacy: 4 }, recoveryKey: false })
    expect(status.keys.map(k => k.kid)).toEqual([kid])
    expect(JSON.stringify(status)).not.toMatch(/wrapped|AQEB/)
  })
})

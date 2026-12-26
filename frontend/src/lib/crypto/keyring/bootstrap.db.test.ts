/**
 * First data key and pepper of an install (roadmap#311), against the migrated
 * schema: created once whatever the number of processes starting together,
 * the pepper keeps the existing token hashes valid, and a new data key is
 * used only once every live process holds it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, truncate } from '../../../__tests__/setup/prisma-test'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))

const vectors = (await import('./testdata/kek-vectors.json')).default
const { ensureKeys, promotePending } = await import('./bootstrap')
const { loadKeyring } = await import('./keyring')
const { pepper } = await import('./state')
const { encryptSecret } = await import('../secret')
const { parseSealed } = await import('./format')

async function holder(processId: string, kids: string[], ageMs = 0) {
  await prismaTest.encryptionKeyHolder.create({
    data: { processId, role: processId.split(':')[0], node: 'n', kids, writesV2: true, seenAt: new Date(Date.now() - ageMs) },
  })
}

beforeEach(async () => {
  vi.stubEnv('APP_SECRET', vectors.appSecret)
  await truncate(['encryption_keys', 'encryption_key_holders'])
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('ensureKeys', () => {
  it('creates one pepper holding APP_SECRET and one pending data key, however many processes start together', async () => {
    await Promise.all([ensureKeys(), ensureKeys(), ensureKeys()])
    const rows = await prismaTest.encryptionKey.findMany()
    expect(rows.filter(r => r.purpose === 'pepper')).toHaveLength(1)
    expect(rows.filter(r => r.purpose === 'dek' && r.state === 'pending')).toHaveLength(1)
    expect(rows.every(r => r.kekRef === vectors.appsecretKekRef && !r.wrapped.includes(vectors.appSecret))).toBe(true)
    await loadKeyring()
    expect(pepper()).toBe(vectors.appSecret)
  })

  it('draws a random pepper when APP_SECRET is not set (KEK from a file)', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const path = await import('node:path')
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'kek-')), 'kek')
    writeFileSync(file, vectors.fileKekHex, { mode: 0o600 })
    vi.stubEnv('APP_SECRET', '')
    vi.stubEnv('PROXCENTER_KEK_PROVIDER', 'file')
    vi.stubEnv('PROXCENTER_KEK_FILE', file)
    await ensureKeys()
    await loadKeyring()
    expect(pepper()).toMatch(/^[0-9a-f]{64}$/)
  })

  it('creates nothing more once a data key is active', async () => {
    await ensureKeys()
    await holder('frontend:a:1', (await prismaTest.encryptionKey.findMany({ where: { purpose: 'dek' } })).map(r => r.kid))
    await promotePending()
    await ensureKeys()
    expect(await prismaTest.encryptionKey.count({ where: { purpose: 'dek' } })).toBe(1)
  })
})

describe('promotePending', () => {
  async function pendingKid() {
    await ensureKeys()
    return (await prismaTest.encryptionKey.findFirstOrThrow({ where: { state: 'pending' } })).kid
  }

  it('waits until every live process holds the new key', async () => {
    const kid = await pendingKid()
    await holder('frontend:a:1', [kid])
    await holder('orchestrator:a:1', [])
    expect(await promotePending()).toBe(false)
    expect((await prismaTest.encryptionKey.findUniqueOrThrow({ where: { kid } })).state).toBe('pending')
  })

  it('activates it then, and ignores processes not seen for two minutes', async () => {
    const kid = await pendingKid()
    await holder('frontend:a:1', [kid])
    await holder('orchestrator:a:1', [kid])
    await holder('orchestrator:gone:1', [], 3 * 60_000)
    expect(await promotePending()).toBe(true)
    const row = await prismaTest.encryptionKey.findUniqueOrThrow({ where: { kid } })
    expect(row.state).toBe('active')
    expect(row.activatedAt).not.toBeNull()
  })

  it('moves the previous active key to retiring', async () => {
    await prismaTest.encryptionKey.create({ data: { kid: 'aaaaaaaa', purpose: 'dek', wrapped: 'w', kekRef: vectors.appsecretKekRef, state: 'active' } })
    await prismaTest.encryptionKey.create({ data: { kid: 'bbbbbbbb', purpose: 'dek', wrapped: 'w', kekRef: vectors.appsecretKekRef, state: 'pending' } })
    await holder('frontend:a:1', ['aaaaaaaa', 'bbbbbbbb'])
    expect(await promotePending()).toBe(true)
    const states = Object.fromEntries((await prismaTest.encryptionKey.findMany()).map(r => [r.kid, r.state]))
    expect(states).toEqual({ aaaaaaaa: 'retiring', bbbbbbbb: 'active' })
  })

  // The nodes of a cluster are updated one after the other, and a version
  // older than the data keys cannot read what is sealed under one.
  describe('the first data key of a high availability cluster', () => {
    const HOUR = 3600_000
    async function firstKeyAged(ageMs: number) {
      vi.stubEnv('HA_ENABLED', 'true')
      const kid = await pendingKid()
      await prismaTest.encryptionKey.update({ where: { kid }, data: { createdAt: new Date(Date.now() - ageMs) } })
      await holder('frontend:a:1', [kid])
      return kid
    }

    it('waits 24 hours, and secrets keep the format every version reads', async () => {
      await firstKeyAged(23 * HOUR)
      expect(await promotePending()).toBe(false)
      await loadKeyring()
      expect(parseSealed(encryptSecret('token'))).toEqual({ version: 'legacy' })
    })

    it('is active after them', async () => {
      const kid = await firstKeyAged(24 * HOUR + 1000)
      expect(await promotePending()).toBe(true)
      await loadKeyring()
      expect(parseSealed(encryptSecret('token'))).toMatchObject({ version: 'v2', kid })
    })

    it('still waits then for a live process that does not hold it', async () => {
      await firstKeyAged(25 * HOUR)
      await holder('orchestrator:b:1', [])
      expect(await promotePending()).toBe(false)
    })

    it('does not delay a later rotation', async () => {
      vi.stubEnv('HA_ENABLED', 'true')
      await prismaTest.encryptionKey.create({ data: { kid: 'aaaaaaaa', purpose: 'dek', wrapped: 'w', kekRef: vectors.appsecretKekRef, state: 'active' } })
      await prismaTest.encryptionKey.create({ data: { kid: 'bbbbbbbb', purpose: 'dek', wrapped: 'w', kekRef: vectors.appsecretKekRef, state: 'pending' } })
      await holder('frontend:a:1', ['aaaaaaaa', 'bbbbbbbb'])
      expect(await promotePending()).toBe(true)
    })
  })

  it('does nothing without a live process (nobody could read the key yet)', async () => {
    await pendingKid()
    expect(await promotePending()).toBe(false)
  })
})

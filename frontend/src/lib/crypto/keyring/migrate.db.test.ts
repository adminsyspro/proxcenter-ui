/**
 * Migration of the stored secrets to the active data key (roadmap#311),
 * against the migrated schema: legacy values and values under an older key
 * move to the active key, whole columns and values inside a JSON document
 * alike; an unreadable value is counted and left alone; the job resumes from
 * wherever it stopped; the values left per key are recorded.
 */
import { createCipheriv, createHash, randomBytes } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema, truncate } from '../../../__tests__/setup/prisma-test'
import { seedDefaultTenant } from '@/__tests__/setup/apiTokens'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))

const { migrateOnce } = await import('./migrate')
const { setKeyring } = await import('./state')
const { decryptSecret } = await import('../secret')
const { sessionIdToken } = await import('@/lib/auth/sessions')

const APP_SECRET = 'migration-test-app-secret'
const ACTIVE = 'aaaaaaaa'
const OLD = 'bbbbbbbb'
const activeKey = randomBytes(32)
const oldKey = randomBytes(32)

function seal(key: Buffer, plain: string): string {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return `${iv.toString('base64')}.${c.getAuthTag().toString('base64')}.${enc.toString('base64')}`
}
const legacy = (plain: string) => seal(createHash('sha256').update(APP_SECRET).digest(), plain)
const underOld = (plain: string) => `v2:${OLD}:${seal(oldKey, plain)}`

// An MSP tenant's connection: a default-tenant PVE connection needs a
// provider_connections row (database trigger), beside the point here.
async function connection(id: string, apiTokenEnc: string) {
  await prismaTest.connection.create({ data: { id, tenantId: 'mig-msp', name: id, baseUrl: `https://${id}:8006`, apiTokenEnc } })
}

beforeEach(async () => {
  vi.stubEnv('APP_SECRET', APP_SECRET)
  await truncate(['Connection', 'settings', 'sessions', 'users', 'tenants', 'encryption_key_usage'])
  await seedDefaultTenant()
  const now = new Date()
  await prismaTest.tenant.create({ data: { id: 'mig-msp', slug: 'mig-msp', name: 'MSP', operatingModel: 'msp', createdAt: now, updatedAt: now } })
  setKeyring(new Map([[ACTIVE, activeKey], [OLD, oldKey]]), ACTIVE, undefined)
})

afterEach(() => {
  setKeyring(new Map(), undefined, undefined)
  vi.unstubAllEnvs()
})

// A pass scans every table of the configuration backup: slower than 5 s on a
// busy shared test database.
describe('migrateOnce', { timeout: 30_000 }, () => {
  it('moves legacy values and values under an older key to the active key, in columns and JSON alike', async () => {
    await connection('c-legacy', legacy('token-legacy'))
    await connection('c-old', underOld('token-old'))
    await prismaTest.setting.create({ data: { key: 'ai', value: { provider: 'openai', openaiKey: `enc:${legacy('sk-live')}` } } })

    expect((await migrateOnce()).resealed).toBeGreaterThanOrEqual(3)

    const conns = await prismaTest.connection.findMany({ orderBy: { id: 'asc' } })
    for (const c of conns) expect(c.apiTokenEnc!.startsWith(`v2:${ACTIVE}:`)).toBe(true)
    expect(conns.map(c => decryptSecret(c.apiTokenEnc!))).toEqual(['token-legacy', 'token-old'])
    const ai = (await prismaTest.setting.findFirstOrThrow({ where: { key: 'ai' } })).value as { openaiKey: string; provider: string }
    expect(ai.provider).toBe('openai')
    expect(ai.openaiKey.startsWith(`enc:v2:${ACTIVE}:`)).toBe(true)
    expect(decryptSecret(ai.openaiKey.slice(4))).toBe('sk-live')
  })

  // Other test files leave sealed values in the shared schema: these tests
  // assert on their own rows, and on totals only relatively.
  it('records what is left under each key, the same counts it returns', async () => {
    await connection('c-legacy', legacy('token-legacy'))
    await connection('c-old', underOld('token-old'))
    const before = await migrateOnce(0)
    expect(before.remaining.legacy).toBeGreaterThanOrEqual(1)
    expect(before.remaining[OLD]).toBeGreaterThanOrEqual(1)
    const after = await migrateOnce()
    const usage = Object.fromEntries((await prismaTest.encryptionKeyUsage.findMany({ where: { side: 'frontend' } })).map(u => [u.kid, u.remaining]))
    expect(usage.legacy).toBe(after.remaining.legacy)
    expect(usage[OLD]).toBe(after.remaining[OLD])
    expect(after.remaining.legacy).toBeLessThan(before.remaining.legacy)
  })

  it('resumes where it stopped, a few values at a time', async () => {
    for (const id of ['c1', 'c2', 'c3']) await connection(id, legacy(id))
    const moved = async () => (await prismaTest.connection.findMany({ where: { id: { in: ['c1', 'c2', 'c3'] } } })).filter(c => c.apiTokenEnc!.startsWith(`v2:${ACTIVE}:`)).length
    let passes = 0
    while ((await moved()) < 3 && passes < 100) {
      const { resealed } = await migrateOnce(1)
      expect(resealed).toBeLessThanOrEqual(1)
      passes++
    }
    expect(await moved()).toBe(3)
    expect(passes).toBeGreaterThanOrEqual(3)
  })

  it('counts a value no key opens and never rewrites it', async () => {
    const foreign = `v2:cccccccc:${seal(randomBytes(32), 'x')}`
    await connection('c-foreign', foreign)
    // A legacy value of another secret: only trying to open it tells it is unreadable.
    await connection('c-other-secret', seal(randomBytes(32), 'y'))
    const result = await migrateOnce()
    expect(result.remaining.unreadable).toBeGreaterThanOrEqual(2)
    expect((await migrateOnce()).remaining.unreadable).toBe(result.remaining.unreadable)
    expect((await prismaTest.connection.findUniqueOrThrow({ where: { id: 'c-foreign' } })).apiTokenEnc).toBe(foreign)
  })

  it('seals the OIDC id_token stored in clear, and the sign-out hint still reads it', async () => {
    const now = new Date()
    await prismaTest.user.create({ data: { id: 'u1', email: 'u1@test.local', createdAt: now, updatedAt: now } })
    await prismaTest.session.create({ data: { id: 's1', userId: 'u1', createdAt: now, lastSeenAt: now, idToken: 'eyJhbGciOi.payload.sig' } })
    await migrateOnce()
    const row = await prismaTest.session.findUniqueOrThrow({ where: { id: 's1' } })
    expect(row.idToken!.startsWith(`v2:${ACTIVE}:`)).toBe(true)
    expect(await sessionIdToken('s1')).toBe('eyJhbGciOi.payload.sig')
  })

  // roadmap#311 review M5: an empty value is no secret; sealed, it would
  // never parse back and come out as a literal "v2:..." string.
  it('leaves an empty id_token as it is', async () => {
    const now = new Date()
    await prismaTest.user.create({ data: { id: 'u1', email: 'u1@test.local', createdAt: now, updatedAt: now } })
    await prismaTest.session.create({ data: { id: 's-empty', userId: 'u1', createdAt: now, lastSeenAt: now, idToken: '' } })
    await migrateOnce()
    expect((await prismaTest.session.findUniqueOrThrow({ where: { id: 's-empty' } })).idToken).toBe('')
  })

  it('does nothing while no data key is active', async () => {
    await connection('c-legacy', legacy('token-legacy'))
    setKeyring(new Map(), undefined, undefined)
    expect((await migrateOnce()).resealed).toBe(0)
  })
})

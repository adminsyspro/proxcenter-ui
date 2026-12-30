/**
 * Key tables of the envelope encryption (roadmap#311), against the migrated
 * schema: one active key per purpose, rows that never hold a clear key.
 */
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'

import { prismaTest, truncate } from '../../../__tests__/setup/prisma-test'

const MIGRATIONS = path.resolve(__dirname, '..', '..', '..', '..', 'prisma', 'migrations')

function keyRow(kid: string, state: string, purpose = 'dek') {
  return { kid, purpose, wrapped: 'w', kekRef: 'appsecret:v1', state }
}

beforeEach(async () => {
  await truncate(['encryption_keys', 'encryption_key_holders', 'encryption_key_usage'])
})

describe('encryption key tables', () => {
  it('keeps one active key per purpose', async () => {
    await prismaTest.encryptionKey.create({ data: keyRow('0a0a0a0a', 'active') })
    await prismaTest.encryptionKey.create({ data: keyRow('pepper', 'active', 'pepper') })
    await prismaTest.encryptionKey.create({ data: keyRow('0b0b0b0b', 'retiring') })
    await expect(prismaTest.encryptionKey.create({ data: keyRow('0c0c0c0c', 'active') })).rejects.toThrow()
  })

  it('records the keys each process holds and the values left per key', async () => {
    await prismaTest.encryptionKeyHolder.create({
      data: { processId: 'frontend:node1:boot', role: 'frontend', node: 'node1', kids: ['0a0a0a0a'], writesV2: false, seenAt: new Date() },
    })
    await prismaTest.encryptionKeyUsage.create({ data: { side: 'frontend', kid: 'legacy', remaining: 3, checkedAt: new Date() } })
    expect((await prismaTest.encryptionKeyHolder.findMany())[0].kids).toEqual(['0a0a0a0a'])
    expect((await prismaTest.encryptionKeyUsage.findMany())[0].remaining).toBe(3)
  })

  it('gives no column a default that could hold key material', () => {
    const dir = readdirSync(MIGRATIONS).find(d => d.endsWith('_encryption_keys'))
    expect(dir).toBeDefined()
    const sql = readFileSync(path.join(MIGRATIONS, dir!, 'migration.sql'), 'utf8')
    expect(sql).not.toMatch(/"wrapped"[^,\n]*DEFAULT/i)
    expect(sql).toMatch(/CREATE UNIQUE INDEX "encryption_keys_one_active_per_purpose" ON "encryption_keys"\("purpose"\) WHERE "state" = 'active'/)
  })
})

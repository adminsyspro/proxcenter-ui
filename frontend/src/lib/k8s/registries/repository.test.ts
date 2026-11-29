import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest'
import { prisma } from '@/lib/db/prisma'
import { createRegistry, listRegistries, findRegistry, updateRegistry, deleteRegistry, recordCheck, connOf, isUniqueViolation } from './repository'
import type { RegistryInput } from './validate'

const input: RegistryInput = {
  name: 'harbor',
  kind: 'harbor',
  apiUrl: 'https://harbor.lab',
  registryHost: 'harbor.lab',
  namespace: null,
  username: 'robot$ci',
  secret: 'robot-secret',
  caDataPem: null,
  insecureSkipTlsVerify: false,
}

const originalSecret = process.env.APP_SECRET

beforeAll(() => {
  process.env.APP_SECRET = 'k8s-registry-repository-test-secret'
})

afterAll(() => {
  if (originalSecret === undefined) delete process.env.APP_SECRET
  else process.env.APP_SECRET = originalSecret
})

beforeEach(async () => {
  await prisma.containerRegistry.deleteMany({})
})

describe('registry repository', () => {
  it('stores the secret encrypted and never serves it', async () => {
    const created = await createRegistry('t1', input, 'u1')
    const raw = await prisma.containerRegistry.findUnique({ where: { id: created.id } })
    expect(raw?.secretEnc).toBeTruthy()
    expect(raw?.secretEnc).not.toContain('robot-secret')
    expect(created).toMatchObject({ name: 'harbor', hasSecret: true, hasCa: false, lastCheckOk: null })
    expect(JSON.stringify(await listRegistries('t1'))).not.toContain('secretEnc')
    expect(connOf(raw).secret).toBe('robot-secret')
  })
  it('is tenant-scoped', async () => {
    const a = await createRegistry('t1', input, 'u1')
    await createRegistry('t2', { ...input, name: 'other' }, 'u1')
    expect((await listRegistries('t1')).map(r => r.name)).toEqual(['harbor'])
    expect(await findRegistry('t2', a.id)).toBeNull()
    await expect(deleteRegistry('t2', a.id)).rejects.toThrow()
  })
  it('a name is unique within a tenant', async () => {
    await createRegistry('t1', input, 'u1')
    const err = await createRegistry('t1', input, 'u1').catch(e => e)
    expect(isUniqueViolation(err)).toBe(true)
    await expect(createRegistry('t2', input, 'u1')).resolves.toBeTruthy()
  })
  it('an update keeps the secret when undefined, clears it when null, and forgets the last check', async () => {
    const r = await createRegistry('t1', input, 'u1')
    await recordCheck('t1', r.id, false, 'x'.repeat(600))
    expect((await findRegistry('t1', r.id)).lastCheckError).toHaveLength(500)
    const kept = await updateRegistry('t1', r.id, { ...input, secret: undefined, apiUrl: 'https://h2.lab' })
    expect(kept).toMatchObject({ apiUrl: 'https://h2.lab', hasSecret: true, lastCheckAt: null, lastCheckOk: null })
    expect(connOf(await findRegistry('t1', r.id)).secret).toBe('robot-secret')
    const cleared = await updateRegistry('t1', r.id, { ...input, secret: null })
    expect(cleared.hasSecret).toBe(false)
    const checked = await recordCheck('t1', r.id, true, null)
    expect(checked.lastCheckOk).toBe(true)
    expect(checked.lastCheckAt).toBeTruthy()
  })
})

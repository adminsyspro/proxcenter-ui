/**
 * roadmap#285: the service account of a domain is locked out by wrong tries.
 * However many users click and desktops join, a refused one is tried once.
 */
import { randomUUID } from 'node:crypto'

import type { VdiDomain } from '@prisma/client'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import { encryptSecret } from '@/lib/crypto/secret'

vi.hoisted(() => { process.env.APP_SECRET ||= 'sign-in-test' })

const { FakeDirectory, makeAuthority, makeCertificate, testDomain } = await import('./__tests__/fakeDirectory')
const { withStoredDirectory } = await import('./directorySignIn')

const ad = new FakeDirectory()
let caPem = ''
let domain: VdiDomain
const HOUR = 60 * 60_000

beforeAll(async () => {
  const ca = await makeAuthority('Corp CA')
  caPem = ca.pem
  await ad.listen('dc1.corp.test', await makeCertificate(ca, 'dc1.corp.test'))
  ad.hook({ connectTimeout: 1_000, timeout: 400 })
})
afterAll(() => ad.close())
beforeEach(() => {
  ad.reset()
  domain = { id: randomUUID(), name: 'Corp', netbiosName: 'CORP', updatedAt: new Date(), createdAt: new Date(), ...testDomain(caPem) } as VdiDomain
})

const wrong = () => ({ ...domain, bindPasswordEnc: encryptSecret('wrong') })
const settled = async (calls: Promise<unknown>[]) => (await Promise.allSettled(calls)).map(r => (r.status === 'fulfilled' ? r.value : r.reason.code ?? r.reason.name))
const ask = (d: VdiDomain, options = {}) => withStoredDirectory(d, async directory => directory.controller, options)

it('tries a refused password once, for all those who ask at the same moment', async () => {
  expect(await settled(Array.from({ length: 6 }, () => ask(wrong())))).toEqual(Array(6).fill('ad_bind_refused'))
  expect(ad.binds).toHaveLength(1)
})

it('and not again for an hour, without a connection even, unless the domain is saved', async () => {
  let now = 1_000_000
  const options = { now: () => now }
  await settled([ask(wrong(), options)])
  now += HOUR - 1
  expect(await settled([ask(wrong(), options)])).toEqual(['ad_bind_refused'])
  expect(ad.connections).toHaveLength(1)
  now += 1
  await settled([ask(wrong(), options)])
  expect(ad.binds).toHaveLength(2)
  expect(await ask({ ...domain, updatedAt: new Date(domain.updatedAt.getTime() + 1) }, options)).toBe('dc1.corp.test')
})

it('does not hold one domain back for another, nor the work of one caller for the next', async () => {
  await settled([ask(wrong())])
  const other = { ...domain, id: randomUUID() }
  let inside = 0
  let most = 0
  await Promise.all([1, 2, 3].map(() => withStoredDirectory(other, async () => {
    most = Math.max(most, ++inside)
    await vi.waitFor(() => expect(most).toBe(3))
  })))
})

it('signs nobody in who has left while waiting', async () => {
  ad.fault = op => (op === 'bind' ? 'mute' : undefined)
  const left = new AbortController()
  const first = ask(domain)
  await vi.waitFor(() => expect(ad.binds).toHaveLength(1))
  const second = ask(domain, { signal: left.signal })
  await vi.waitFor(() => expect(ad.connections).toHaveLength(2))
  left.abort()
  expect(await settled([first, second])).toEqual(['ad_unreachable', 20])
  expect(ad.binds).toHaveLength(1)
})

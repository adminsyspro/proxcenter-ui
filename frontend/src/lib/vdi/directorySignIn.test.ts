/**
 * roadmap#285: the service account of a domain is locked out by wrong tries.
 * However many users click and desktops join, a refused one is tried once.
 */
import { randomUUID } from 'node:crypto'

import type { VdiDomain } from '@prisma/client'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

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
  for (const dc of ['dc1.corp.test', 'dc2.corp.test', 'dc3.corp.test']) await ad.listen(dc, await makeCertificate(ca, dc))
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

it.each([1, 80])('forgets at once a sign-in that ended with code %i: it says nothing of the password', async code => {
  ad.fault = op => (op === 'bind' && ad.binds.length === 1 ? code : undefined)
  expect(await settled([ask(domain)])).toEqual(['ad_unreachable'])
  expect(await ask(domain)).toBe('dc1.corp.test')
})

it('comes back after 5 minutes to an account that was locked, not disabled', async () => {
  const at = (minutes: number) => ({ now: () => minutes * 60_000 })
  for (const [data, minutes] of [['775', 5], ['533', 60]] as const) {
    ad.reset()
    const other = { ...domain, id: randomUUID() }
    ad.said = `80090308: LdapErr: DSID-0C090511, comment: AcceptSecurityContext error, data ${data}, v4563`
    ad.fault = op => (op === 'bind' ? 49 : undefined)
    expect(await settled([ask(other, at(0))])).toEqual(['ad_bind_refused'])
    ad.fault = () => undefined
    expect(await settled([ask(other, at(minutes - 0.1))]), data).toEqual(['ad_bind_refused'])
    expect(await ask(other, at(minutes)), data).toBe('dc1.corp.test')
  }
})

describe('a controller that was silent', () => {
  const three = () => ({ ...domain, controllers: ['dc1.corp.test', 'dc2.corp.test', 'dc3.corp.test'] })
  const at = (ms: number) => ({ now: () => ms })

  it('is asked last for 5 minutes, unless the domain is saved', async () => {
    ad.fault = (op, _dn, dc) => (op === 'hello' && dc !== 'dc3.corp.test' ? 'cut' : undefined)
    expect(await ask(three(), at(0))).toBe('dc3.corp.test')
    expect(ad.connections).toEqual(['dc1.corp.test', 'dc2.corp.test', 'dc3.corp.test'])
    ad.connections = []
    expect(await ask(three(), at(299_999))).toBe('dc3.corp.test')
    expect(ad.connections).toEqual(['dc3.corp.test'])
    ad.fault = () => undefined
    expect(await ask({ ...three(), updatedAt: new Date(domain.updatedAt.getTime() + 1) }, at(1))).toBe('dc1.corp.test')
    expect(await ask({ ...three(), id: randomUUID() }, at(1))).toBe('dc1.corp.test')
  })

  it('and first again after them', async () => {
    ad.fault = (op, _dn, dc) => (op === 'hello' && dc === 'dc1.corp.test' ? 'cut' : undefined)
    await ask(three(), at(0))
    ad.fault = () => undefined
    expect(await ask(three(), at(299_999))).toBe('dc2.corp.test')
    expect(await ask(three(), at(300_000))).toBe('dc1.corp.test')
  })

  it('is still asked when no other answers', async () => {
    ad.fault = (op, _dn, dc) => (op === 'hello' && dc === 'dc1.corp.test' ? 'cut' : undefined)
    await ask(three(), at(0))
    ad.fault = (op, _dn, dc) => (op === 'hello' && dc !== 'dc1.corp.test' ? 'cut' : undefined)
    expect(await ask(three(), at(1))).toBe('dc1.corp.test')
  })

  it('is known also when its caller did not wait for the next one, and when it was silent at the sign-in', async () => {
    const left = new AbortController()
    ad.fault = (op, _dn, dc) => (op === 'hello' && dc === 'dc1.corp.test' ? 'mute' : undefined)
    const gone = settled([ask(three(), { ...at(0), signal: left.signal })])
    await vi.waitFor(() => expect(ad.connections).toEqual(['dc1.corp.test']))
    left.abort()
    await gone
    expect(ad.binds).toEqual([])
    ad.connections = []
    ad.fault = (op, _dn, dc) => (op === 'bind' && dc === 'dc2.corp.test' ? 'mute' : undefined)
    expect(await settled([ask(three(), at(1))])).toEqual(['ad_unreachable'])
    expect(await ask(three(), at(2))).toBe('dc3.corp.test')
  })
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

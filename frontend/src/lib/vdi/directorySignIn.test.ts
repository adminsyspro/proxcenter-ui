/**
 * roadmap#285: the service account of a domain is locked out by wrong tries.
 * However many users click and desktops join, a refused one is tried once.
 */
import { randomUUID } from 'node:crypto'

import type { VdiDomain } from '@prisma/client'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { encryptSecret } from '@/lib/crypto/secret'

vi.hoisted(() => { process.env.APP_SECRET ||= 'sign-in-test' })
const audit = vi.hoisted(() => vi.fn<(entry: any) => Promise<string>>())
vi.mock('@/lib/audit', () => ({ audit }))

const { FakeDirectory, makeAuthority, makeCertificate, testDomain } = await import('./__tests__/fakeDirectory')
const { withStoredDirectory } = await import('./directorySignIn')
const { domainState } = await import('./domainState')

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
  audit.mockReset().mockResolvedValue('a')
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

describe('what the provider is told before the users call', () => {
  const at = (ms: number) => ({ now: () => ms })
  const iso = (ms: number) => new Date(ms).toISOString()
  const two = () => ({ ...domain, controllers: ['dc1.corp.test', 'dc2.corp.test'] })
  const silent = (...names: string[]) => { ad.fault = (op, _dn, dc) => (op === 'hello' && (names.length === 0 || names.includes(dc)) ? 'cut' : undefined) }
  const told = () => audit.mock.calls.map(c => c[0].errorMessage)

  it('knows nothing of a domain nobody asked, and does not ask it to say so', () => {
    expect(domainState(domain)).toEqual({ status: 'unknown', unusable: [] })
    expect(ad.connections).toEqual([])
  })

  it('knows since when a domain works', async () => {
    await ask(domain, at(1_000))
    await ask(domain, at(2_000))
    expect(domainState(domain)).toEqual({ status: 'ok', at: iso(2_000), unusable: [] })
    expect(audit).not.toHaveBeenCalled()
  })

  it.each([
    ['refused', '52e', 'ad_bind_refused', HOUR],
    ['locked', '775', 'ad_account_locked', HOUR / 12],
  ])('journals a service account that is %s once, in the tenant of the provider, however often it is tried again', async (_what, data, code, wait) => {
    ad.said = `80090308: LdapErr: DSID-0C090511, comment: AcceptSecurityContext error, data ${data}, v4563`
    ad.fault = op => (op === 'bind' ? 49 : undefined)
    for (const ms of [1_000, 1_001, 1_000 + wait, 1_000 + 2 * wait]) await settled([ask(domain, at(ms)), ask(domain, at(ms))])
    expect(ad.binds).toHaveLength(3)
    expect(domainState(domain)).toEqual({ status: 'trouble', code, since: iso(1_000), at: iso(1_000 + 2 * wait), unusable: [] })
    expect(audit).toHaveBeenCalledExactlyOnceWith({
      action: 'vdi.domain.unavailable', category: 'vdi', tenantId: 'default', resourceType: 'vdi_domain', resourceId: domain.id, resourceName: 'Corp',
      status: 'failure', errorMessage: code, details: { controllers: ['dc1.corp.test'] },
    })
    ad.fault = () => undefined
    await ask(domain, at(1_000 + 3 * wait))
    expect(domainState(domain)).toMatchObject({ status: 'ok' })
    // Another day, another refusal.
    ad.fault = op => (op === 'bind' ? 49 : undefined)
    await settled([ask(domain, at(2_000 + 3 * wait))])
    expect(told()).toEqual([code, code])
  })

  it('takes a password it cannot read for a refused one: nobody signs in with it', async () => {
    const unreadable = { ...domain, bindPasswordEnc: 'garbage' }
    await settled([ask(unreadable, at(1_000)), ask(unreadable, at(2_000))])
    expect(domainState(domain)).toMatchObject({ status: 'trouble', code: 'ad_bind_refused', since: iso(1_000) })
    expect(told()).toEqual(['ad_bind_refused'])
  })

  it('journals a domain that does not answer once per outage, and only once none of its controllers does', async () => {
    silent('dc1.corp.test')
    await ask(two(), at(1_000))
    expect(domainState(two())).toEqual({ status: 'ok', at: iso(1_000), unusable: ['dc1.corp.test'] })
    silent()
    for (const ms of [2_000, 3_000, 400_000]) await settled([ask(two(), at(ms))])
    expect(domainState(two())).toEqual({ status: 'trouble', code: 'ad_unreachable', since: iso(2_000), at: iso(400_000), unusable: [] })
    expect(audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errorMessage: 'ad_unreachable', details: { controllers: ['dc1.corp.test', 'dc2.corp.test'] } }))
    ad.fault = () => undefined
    await ask(two(), at(500_000))
    expect(domainState(two())).toMatchObject({ status: 'ok' })
    silent()
    await settled([ask(two(), at(600_000))])
    expect(told()).toEqual(['ad_unreachable', 'ad_unreachable'])
  })

  it('says that a certificate is refused rather than that nobody answers', async () => {
    const other = await makeAuthority('Another CA')
    const mixed = { ...two(), caPem: other.pem }
    silent('dc1.corp.test')
    await settled([ask(mixed, at(1_000))])
    expect(domainState(mixed)).toMatchObject({ status: 'trouble', code: 'ad_certificate' })
    expect(told()).toEqual(['ad_certificate'])
  })

  it('does not take the silence of the one controller it was told to ask for that of the domain', async () => {
    silent()
    await settled([ask(two(), { ...at(1_000), controllers: ['dc1.corp.test'] })])
    expect(domainState(two())).toEqual({ status: 'unknown', unusable: ['dc1.corp.test'] })
    expect(audit).not.toHaveBeenCalled()
    await settled([ask(two(), { ...at(2_000), controllers: ['dc2.corp.test'] })])
    expect(domainState(two())).toMatchObject({ status: 'trouble', code: 'ad_unreachable', since: iso(2_000) })
    expect(told()).toEqual(['ad_unreachable'])
  })

  it('does not hold against a controller for ever a silence that nobody met again', async () => {
    silent('dc2.corp.test')
    await settled([ask(two(), { ...at(1_000), controllers: ['dc2.corp.test'] })])
    await ask(two(), at(2_000))
    expect(domainState(two()).unusable).toEqual(['dc2.corp.test'])
    await ask(two(), at(HOUR))
    expect(domainState(two())).toEqual({ status: 'ok', at: iso(HOUR), unusable: [] })
  })

  it('forgets all that when the domain is saved, and hears nothing more of the settings before', async () => {
    await settled([ask(wrong(), at(1_000))])
    const saved = { ...domain, updatedAt: new Date(domain.updatedAt.getTime() + 1) }
    expect(domainState(saved)).toEqual({ status: 'unknown', unusable: [] })
    await ask(saved, at(2_000))
    silent()
    await settled([ask({ ...domain, bindPasswordEnc: wrong().bindPasswordEnc }, at(HOUR * 2))])
    expect(domainState(saved)).toMatchObject({ status: 'ok' })
    expect(told()).toEqual(['ad_bind_refused'])
  })

  it('answers whoever asked even when the journal cannot be written', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    audit.mockRejectedValue(new Error('database gone'))
    expect(await settled([ask(wrong())])).toEqual(['ad_bind_refused'])
    await vi.waitFor(() => expect(log.mock.calls.flat().join()).toContain('database gone'))
    log.mockRestore()
  })
})

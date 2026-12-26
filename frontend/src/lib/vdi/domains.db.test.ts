import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest } from '@/__tests__/setup/prisma-test'

vi.hoisted(() => { process.env.APP_SECRET ||= 'domains-test' })
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))

const { BIND_PASSWORD, DIRECTORY_TEXT, FakeDirectory, makeAuthority, makeCertificate, testDomain } = await import('./__tests__/fakeDirectory')
const { tryDomain } = await import('./domains')
const { encryptSecret } = await import('@/lib/crypto/secret')

const ad = new FakeDirectory()
let caPem = ''
const domain = (over: Record<string, unknown> = {}) => ({ ...testDomain(caPem), netbiosName: 'CORP', ...over })
const ALL = ['connect', 'certificate', 'sign_in', 'names', 'ou', 'create', 'delete']
/** The steps as `name` or `name: code`. */
const run = async (over: Record<string, unknown> = {}) => {
  const report = await tryDomain(domain(over))
  const told = JSON.stringify(report)
  for (const secret of [BIND_PASSWORD, DIRECTORY_TEXT]) expect(told).not.toContain(secret)
  return { ...report, steps: report.steps.map(s => (s.ok === false ? `${s.step}: ${s.code}` : s.step)) }
}
const computers = () => ad.entries.filter(e => e.dn.startsWith('CN=PXC-TEST-')).map(e => e.dn.slice(3, 18))
const added = () => ad.ops.find(o => o.op === 'add')?.dn.slice(3, 18)

beforeAll(async () => {
  const ca = await makeAuthority('Corp CA')
  caPem = ca.pem
  await ad.listen('dc1.corp.test', await makeCertificate(ca, 'dc1.corp.test'))
  await ad.listen('dc2.corp.test', await makeCertificate(ca, 'dc2.corp.test'))
  await ad.listen('wrong.corp.test', await makeCertificate(ca, 'dc1.corp.test'))
  ad.hook({ connectTimeout: 400, timeout: 400 })
})
afterAll(() => ad.close())
beforeEach(() => ad.reset())

describe('trying a domain', () => {
  it('goes through every step, in order, and leaves nothing behind', async () => {
    expect(await run()).toEqual({ ok: true, controller: 'dc1.corp.test', steps: ALL, names: { dnsName: 'corp.test', netbiosName: 'CORP' }, leftover: null })
    expect(added()).toMatch(/^PXC-TEST-[0-9A-F]{6}$/)
    expect(computers()).toEqual([])
    expect(ad.binds).toHaveLength(1)
  })

  it.each([
    ['no controller', { controllers: ['nobody.corp.test'] }, ['connect: ad_unreachable']],
    ['a certificate for another name', { controllers: ['wrong.corp.test'] }, ['connect', 'certificate: ad_certificate']],
    ['a wrong password', { bindPasswordEnc: encryptSecret('wrong') }, ['connect', 'certificate', 'sign_in: ad_bind_refused']],
    ['another NetBIOS name', { netbiosName: 'OTHER' }, ['connect', 'certificate', 'sign_in', 'names: ad_netbios_name_differs']],
    ['another DNS name', { dnsName: 'other.test' }, ['connect', 'certificate', 'sign_in', 'names: ad_dns_name_differs']],
    ['an OU that is not there', { computersOu: 'OU=Nowhere,DC=corp,DC=test' }, ['connect', 'certificate', 'sign_in', 'names', 'ou: ad_ou_not_found']],
  ])('stops at %s', async (_what, over, steps) => {
    expect(await run(over)).toMatchObject({ ok: false, steps, leftover: null })
    expect(ad.ops.some(o => o.op === 'add')).toBe(false)
  })

  it.each(['mute', 'cut', 51, 52, 1, 80] as const)('says it is the sign-in that got no answer (%s) from a controller that did answer before', async fault => {
    ad.fault = op => (op === 'bind' ? fault : undefined)
    const steps = ['connect', 'certificate', 'sign_in: ad_unreachable']
    expect(await run()).toMatchObject({ ok: false, controller: null, steps, leftover: null })
    // Still the most there is to say when another one is off.
    expect(await run({ controllers: ['dc1.corp.test', 'nobody.corp.test'] })).toMatchObject({ steps })
  })

  it('gives the names it read, whether none was typed or another one', async () => {
    const names = { dnsName: 'corp.test', netbiosName: 'CORP' }
    expect(await run({ netbiosName: '' })).toMatchObject({ ok: true, names })
    expect(await run({ netbiosName: 'corp' })).toMatchObject({ ok: true, names })
    expect(await run({ netbiosName: 'OTHER' })).toMatchObject({ ok: false, names })
  })

  it('says it may not create in this OU', async () => {
    expect(await run({ computersOu: 'OU=Servers,DC=corp,DC=test' })).toMatchObject({ ok: false, steps: [...ALL.slice(0, 5), 'create: ad_refused'], leftover: null })
  })
})

describe('the trial computer', () => {
  /** Fails an operation that comes after the creation, `times` times. */
  const after = (op: string, what: number | 'cut' | 'cut_after', times = 1) => {
    let left = times
    ad.fault = o => (o === op && added() && left-- > 0 ? what : undefined)
  }

  it('is removed when it was created but could not be read back', async () => {
    after('search', 51)
    expect(await run()).toMatchObject({ ok: false, steps: [...ALL.slice(0, 5), 'create: ad_unreachable'], leftover: null })
    expect(added()).toBeDefined()
    expect(computers()).toEqual([])
  })

  it('is removed over a new connection, to the same controller, when the first ended', async () => {
    ad.fault = o => (o === 'add' ? 'cut_after' : undefined)
    expect(await run({ controllers: ['nobody.corp.test', 'dc2.corp.test', 'dc1.corp.test'] })).toMatchObject({ ok: false, controller: 'dc2.corp.test', leftover: null })
    expect(computers()).toEqual([])
    expect(ad.binds.map(b => b.controller)).toEqual(['dc2.corp.test', 'dc2.corp.test'])
  })

  it('is removed when the deletion failed once', async () => {
    after('delete', 'cut')
    expect(await run()).toMatchObject({ ok: false, steps: [...ALL.slice(0, 6), 'delete: ad_unreachable'], leftover: null })
    expect(computers()).toEqual([])
  })

  it('is named when it cannot be removed', async () => {
    after('delete', 50, 99)
    const report = await run()
    expect(report).toMatchObject({ ok: false, steps: [...ALL.slice(0, 6), 'delete: ad_refused'], leftover: added() })
    expect(computers()).toEqual([report.leftover])
  })

  it('is named when its creation was never answered, even if it is not there yet', async () => {
    ad.fault = o => (o === 'add' ? 'cut' : undefined)
    expect(await run()).toMatchObject({ ok: false, steps: [...ALL.slice(0, 5), 'create: ad_unreachable'], leftover: added() })
    expect(computers()).toEqual([])
  })

  it('is named when nobody can say whether it is there', async () => {
    ad.fault = o => (o === 'add' ? 'cut_after' : o === 'bind' && added() ? 52 : undefined)
    expect((await run()).leftover).toBe(added())
  })

  it('never takes away a computer that has its name and is not it', async () => {
    let theirs: string | undefined
    ad.fault = (o, dn) => {
      if (o === 'add' && !theirs) theirs = ad.computer(dn.slice(3, 18), { description: 'theirs' }).guid
      return undefined
    }
    expect(await run()).toMatchObject({ ok: false, steps: [...ALL.slice(0, 5), 'create: ad_name_taken'], leftover: null })
    expect(ad.entries.some(e => e.guid === theirs)).toBe(true)
  })
})

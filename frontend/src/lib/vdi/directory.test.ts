import tls from 'node:tls'

import { Client } from 'ldapts'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { encryptSecret } from '@/lib/crypto/secret'

vi.hoisted(() => { process.env.APP_SECRET ||= 'directory-test' })

const { BIND_PASSWORD, BIND_USER, DIRECTORY_TEXT, FakeDirectory, makeAuthority, makeCertificate, oneTime, OU, sidBytes, testDomain } = await import('./__tests__/fakeDirectory')
const { computerMarker, DirectoryError, ouInDomain, parseDn, withDirectory } = await import('./directory')

const ad = new FakeDirectory()
let ca: Awaited<ReturnType<typeof makeAuthority>>
let otherCa: typeof ca
const MARKER = computerMarker('d1')

const domain = (over: Record<string, unknown> = {}) => testDomain(ca.pem, over)
/** The whole error, to be sure nothing of the directory is in it. */
const failure = async (p: Promise<unknown>) => {
  const e = await p.then(() => { throw new Error('nothing was refused') }, (err: unknown) => err)
  expect(e).toBeInstanceOf(DirectoryError)
  const error = e as InstanceType<typeof DirectoryError>
  expect(error.message).toBe(error.code)
  expect(error.cause).toBeUndefined()
  expect(`${error.stack} ${JSON.stringify(error)}`).not.toContain(DIRECTORY_TEXT)
  return error.code
}

beforeAll(async () => {
  ;[ca, otherCa] = await Promise.all([makeAuthority('Corp CA'), makeAuthority('Another CA')])
  const [dc1, dc2, wrongName, expired] = await Promise.all([
    makeCertificate(ca, 'dc1.corp.test'), makeCertificate(ca, 'dc2.corp.test'), makeCertificate(ca, 'elsewhere.corp.test'),
    makeCertificate(ca, 'expired.corp.test', { notBefore: new Date(Date.now() - 7_200_000), notAfter: new Date(Date.now() - 3_600_000) }),
  ])
  await ad.listen('dc1.corp.test', dc1)
  await ad.listen('dc2.corp.test', dc2)
  await ad.listen('wrong-name.corp.test', wrongName)
  await ad.listen('expired.corp.test', expired)
  await ad.listen('silent.corp.test', 'silent')
  await ad.listen('old-tls.corp.test', { ...(await makeCertificate(ca, 'old-tls.corp.test')), minVersion: 'TLSv1.1', maxVersion: 'TLSv1.1', ciphers: 'DEFAULT@SECLEVEL=0' })
  ad.hook({ connectTimeout: 400, timeout: 400 })
})
afterAll(() => ad.close())
beforeEach(() => ad.reset())

describe('reaching a controller', () => {
  it('signs in once, says which controller answered and always unbinds', async () => {
    expect(await withDirectory(domain(), async d => d.controller)).toBe('dc1.corp.test')
    expect(ad.binds).toEqual([{ controller: 'dc1.corp.test', user: BIND_USER, ok: true }])
    await expect(withDirectory(domain(), async () => { throw new Error('mine') })).rejects.toThrow('mine')
    await vi.waitFor(() => expect(ad.unbound).toBe(2))
  })

  it.each([
    ['a certificate for another name', 'wrong-name.corp.test'],
    ['an expired certificate', 'expired.corp.test'],
  ])('refuses %s, before any password is sent', async (_what, controller) => {
    expect(await failure(withDirectory(domain({ controllers: [controller] }), async d => d.names()))).toBe('ad_certificate')
    expect(ad.binds).toEqual([])
  })

  it('refuses a CA it was not given, and the system CAs do not know ours', async () => {
    expect(await failure(withDirectory(domain({ caPem: otherCa.pem }), async d => d.names()))).toBe('ad_certificate')
    expect(await failure(withDirectory(domain({ caPem: null }), async d => d.names()))).toBe('ad_certificate')
    expect(ad.binds).toEqual([])
  })

  it('takes a bundle of CAs', async () => {
    expect(await withDirectory(domain({ caPem: `${otherCa.pem}\n${ca.pem}` }), async d => d.controller)).toBe('dc1.corp.test')
  })

  it('verifies the certificate even when the environment turns it off for Node', async () => {
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0')
    try {
      expect(await failure(withDirectory(domain({ controllers: ['wrong-name.corp.test'] }), async d => d.names()))).toBe('ad_certificate')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('does not speak a TLS older than 1.2', async () => {
    const before = tls.DEFAULT_MIN_VERSION
    tls.DEFAULT_MIN_VERSION = 'TLSv1'
    try {
      expect(await failure(withDirectory(domain({ controllers: ['old-tls.corp.test'] }), async d => d.names()))).toBe('ad_unreachable')
    } finally {
      tls.DEFAULT_MIN_VERSION = before
    }
  })

  it('tries a wrong password on one controller only, once', async () => {
    const wrong = domain({ controllers: ['dc1.corp.test', 'dc2.corp.test'], bindPasswordEnc: encryptSecret('wrong') })
    expect(await failure(withDirectory(wrong, async d => d.names()))).toBe('ad_bind_refused')
    expect(ad.binds).toEqual([{ controller: 'dc1.corp.test', user: BIND_USER, ok: false }])
  })

  it('never signs in with an empty or unreadable password, which a directory takes for an anonymous one', async () => {
    for (const bindPasswordEnc of [encryptSecret(''), 'not-a-secret']) {
      expect(await failure(withDirectory(domain({ bindPasswordEnc }), async d => d.names()))).toBe('ad_bind_refused')
    }
    expect(ad.binds).toEqual([])
  })

  it.each(['silent.corp.test', 'nobody.corp.test', 'wrong-name.corp.test'])('goes on to the second controller when the first is %s', async first => {
    expect(await withDirectory(domain({ controllers: [first, 'dc2.corp.test'] }), async d => d.controller)).toBe('dc2.corp.test')
  })

  it.each([['never answers', 'mute'], ['says it is not available', 52], ['refuses to talk', 1], ['hangs up', 'cut']] as const)('leaves a controller that %s before the password is sent', async (_what, fault) => {
    ad.fault = (op, _dn, controller) => (op === 'hello' && controller === 'dc1.corp.test' ? fault : undefined)
    expect(await withDirectory(domain({ controllers: ['dc1.corp.test', 'dc2.corp.test'] }), async d => d.controller)).toBe('dc2.corp.test')
    expect(ad.binds.map(b => b.controller)).toEqual(['dc2.corp.test'])
  })

  it.each([['busy', 51], ['not available', 52]] as const)('leaves a controller that says at the sign-in that it is %s: it has judged nothing', async (_what, fault) => {
    ad.fault = (op, _dn, controller) => (op === 'bind' && controller === 'dc1.corp.test' ? fault : undefined)
    const two = domain({ controllers: ['dc1.corp.test', 'dc2.corp.test'] })
    expect(await withDirectory(two, async d => d.controller)).toBe('dc2.corp.test')
    expect(ad.binds.map(b => b.controller)).toEqual(['dc1.corp.test', 'dc2.corp.test'])
    ad.fault = op => (op === 'bind' ? fault : undefined)
    expect(await failure(withDirectory(two, async d => d.names()))).toBe('ad_unreachable')
  })

  it.each([1, 8, 53, 80])('says nothing of the password when the sign-in ends with code %i, and gives it to no other controller', async code => {
    ad.fault = op => (op === 'bind' ? code : undefined)
    const e: any = await withDirectory(domain({ controllers: ['dc1.corp.test', 'dc2.corp.test'] }), async d => d.names()).catch(x => x)
    expect([e.code, e.signingIn]).toEqual(['ad_unreachable', true])
    expect(ad.binds.map(b => b.controller)).toEqual(['dc1.corp.test'])
  })

  it.each([['never answers', 'mute'], ['hangs up', 'cut']] as const)('gives the password to no other controller when the one that has it %s', async (_what, fault) => {
    ad.fault = op => (op === 'bind' ? fault : undefined)
    expect(await failure(withDirectory(domain({ controllers: ['dc1.corp.test', 'dc2.corp.test'] }), async d => d.names()))).toBe('ad_unreachable')
    expect(ad.binds.map(b => b.controller)).toEqual(['dc1.corp.test'])
    expect(ad.connections).toEqual(['dc1.corp.test'])
  })

  it('does not send the password over another connection than the one that answered', async () => {
    const search = Client.prototype.search
    const spy = vi.spyOn(Client.prototype, 'search').mockImplementationOnce(async function (this: Client, ...args) {
      const found = await search.apply(this, args)
      ad.drop()
      await vi.waitFor(() => expect(this.isConnected).toBe(false))
      return found
    })
    try {
      expect(await withDirectory(domain({ controllers: ['dc1.corp.test', 'dc2.corp.test'] }), async d => d.controller)).toBe('dc2.corp.test')
    } finally {
      spy.mockRestore()
    }
    expect(ad.connections).toEqual(['dc1.corp.test', 'dc2.corp.test'])
    expect(ad.binds.map(b => b.controller)).toEqual(['dc2.corp.test'])
  })

  it('says unreachable when nobody answers, and a certificate rather than that when one was refused', async () => {
    expect(await failure(withDirectory(domain({ controllers: ['silent.corp.test', 'nobody.corp.test'] }), async d => d.names()))).toBe('ad_unreachable')
    expect(await failure(withDirectory(domain({ controllers: ['wrong-name.corp.test', 'nobody.corp.test'] }), async d => d.names()))).toBe('ad_certificate')
  })

  it('speaks to the controller asked for and to no other, if the domain still has it', async () => {
    const two = domain({ controllers: ['dc1.corp.test', 'dc2.corp.test', 'silent.corp.test'] })
    expect(await withDirectory(two, async d => d.controller, { controller: 'dc2.corp.test' })).toBe('dc2.corp.test')
    expect(await failure(withDirectory(two, async d => d.names(), { controller: 'silent.corp.test' }))).toBe('ad_unreachable')
    expect(await failure(withDirectory(domain(), async d => d.names(), { controller: 'dc2.corp.test' }))).toBe('ad_unreachable')
    expect(ad.binds.map(b => b.controller)).toEqual(['dc2.corp.test'])
  })

  it('does not run the work again elsewhere once it started', async () => {
    ad.fault = op => (op === 'search' ? 'cut' : undefined)
    let runs = 0
    const work = withDirectory(domain({ controllers: ['dc1.corp.test', 'dc2.corp.test'] }), async d => { runs++; return d.names() })
    expect(await failure(work)).toBe('ad_unreachable')
    expect(runs).toBe(1)
  })

  it('never goes on over a new connection, which would not be signed in', async () => {
    await withDirectory(domain(), async d => {
      ad.fault = () => 'cut'
      expect(await failure(d.names())).toBe('ad_unreachable')
      ad.fault = () => undefined
      const seen = ad.ops.length
      expect(await failure(d.names())).toBe('ad_unreachable')
      expect(ad.ops).toHaveLength(seen)
    })
  })
})

describe('computers', () => {
  it('creates one as the trial did, and finds it again', async () => {
    const password = oneTime()
    const { guid } = await withDirectory(domain(), d => d.createComputer('VDI-1', MARKER, password))
    const e = ad.byName('VDI-1')!
    expect(guid).toBe(e.guid)
    expect(e.dn).toBe(`CN=VDI-1,${OU}`)
    expect(ad.passwordOf(e)).toBe(`"${password}"`)
    const { unicodepwd: _, ...attrs } = e.attrs
    expect(Object.fromEntries(Object.entries(attrs).map(([k, v]) => [k, v.map(String)]))).toEqual({
      objectclass: ['computer'], samaccountname: ['VDI-1$'], useraccountcontrol: ['4096'], dnshostname: ['VDI-1.corp.test'], description: ['ProxCenter VDI d1'],
      // Without its HOST names, a Microsoft domain lets the desktop join, then nobody sign in to it.
      serviceprincipalname: ['HOST/VDI-1', 'HOST/VDI-1.corp.test', 'RestrictedKrbHost/VDI-1', 'RestrictedKrbHost/VDI-1.corp.test'],
    })
    expect(await withDirectory(domain(), d => d.findComputer('vdi-1'))).toEqual({ guid, marker: MARKER })
  })

  it('writes in an OU whose name holds a comma', async () => {
    expect(parseDn('OU=Postes\\, VDI , dc=corp,DC=test')?.toString()).toBe('OU=Postes\\, VDI,DC=corp,DC=test')
    ad.fault = op => (op === 'add' ? 50 : undefined)
    await failure(withDirectory(domain({ computersOu: 'OU=Postes\\, VDI,DC=corp,DC=test' }), d => d.createComputer('VDI-1', MARKER, oneTime())))
    expect(ad.ops.find(o => o.op === 'add')?.dn).toBe('CN=VDI-1,OU=Postes\\, VDI,DC=corp,DC=test')
  })

  it.each([['our OU', OU], ['another OU', 'OU=Servers,DC=corp,DC=test']])('refuses a name already used in %s and leaves its holder alone', async (_where, ou) => {
    const theirs = ad.computer('VDI-1', { ou, description: 'mail server' })
    const before = JSON.stringify(theirs.attrs)
    expect(await failure(withDirectory(domain(), d => d.createComputer('VDI-1', MARKER, oneTime())))).toBe('ad_name_taken')
    expect(ad.entries.filter(e => e.dn.startsWith('CN=VDI-1,'))).toEqual([theirs])
    expect(JSON.stringify(theirs.attrs)).toBe(before)
    expect(await withDirectory(domain(), d => d.findComputer('VDI-1'))).toEqual({ guid: theirs.guid, marker: 'mail server' })
  })

  it('says a refusal of the directory without its words', async () => {
    ad.fault = op => (op === 'add' ? 50 : undefined)
    expect(await failure(withDirectory(domain(), d => d.createComputer('VDI-1', MARKER, oneTime())))).toBe('ad_refused')
  })

  it('finds nobody under a free name, and a computer without a description', async () => {
    ad.computer('VDI-2')
    expect(await withDirectory(domain(), async d => [await d.findComputer('VDI-1'), (await d.findComputer('VDI-2'))?.marker])).toEqual([null, null])
  })

  it('changes the password of the very computer of this desktop only', async () => {
    const ours = ad.computer('VDI-1', { description: MARKER })
    const theirs = ad.computer('VDI-2', { description: 'kiosk' })
    const another = ad.computer('VDI-4', { description: computerMarker('d2') })
    const moved = ad.computer('VDI-3', { description: MARKER, ou: 'OU=Servers,DC=corp,DC=test' })
    const password = oneTime()
    await withDirectory(domain(), async d => {
      await d.setComputerPassword(ours.guid, MARKER, password)
      expect(await failure(d.setComputerPassword(another.guid, MARKER, password))).toBe('ad_refused')
      expect(await failure(d.setComputerPassword(theirs.guid, MARKER, password))).toBe('ad_refused')
      expect(await failure(d.setComputerPassword(moved.guid, MARKER, password))).toBe('ad_refused')
      expect(await failure(d.setComputerPassword('00000000-0000-0000-0000-000000000000', MARKER, password))).toBe('ad_refused')
    })
    expect(ad.passwordOf(ours)).toBe(`"${password}"`)
    expect(ad.ops.filter(o => o.op === 'modify').map(o => o.dn)).toEqual([`<GUID=${ours.guid}>`])
  })
})

describe('deleting a computer', () => {
  it('deletes it when its GUID and its marker are ours, then says it is gone', async () => {
    const ours = ad.computer('VDI-1', { description: MARKER })
    const other = ad.computer('VDI-2', { description: computerMarker('d2') })
    expect(await withDirectory(domain(), d => d.deleteComputer(ours.guid, MARKER))).toBe('deleted')
    expect(ad.byName('VDI-1')).toBeUndefined()
    expect(ad.byName('VDI-2')).toBe(other)
    // Looked at in our OU, then deleted by GUID, one right after the other.
    expect(ad.ops.map(o => [o.op, o.dn])).toEqual([['search', OU], ['delete', `<GUID=${ours.guid}>`]])
    expect(await withDirectory(domain(), d => d.deleteComputer(ours.guid, MARKER))).toBe('gone')
  })

  it.each([
    ['another marker', { description: computerMarker('d2') }],
    ['no marker', {}],
    ['our marker, but moved out of our OU', { description: MARKER, ou: 'OU=Servers,DC=corp,DC=test' }],
  ])('leaves a computer with %s', async (_what, over) => {
    const theirs = ad.computer('VDI-1', over)
    expect(await withDirectory(domain(), d => d.deleteComputer(theirs.guid, MARKER))).toBe('not_ours')
    expect(ad.byName('VDI-1')).toBe(theirs)
    expect(ad.ops.some(o => o.op === 'delete')).toBe(false)
  })

  it('takes what is under it too, and asks for that only when there is something', async () => {
    const plain = ad.computer('VDI-1', { description: MARKER })
    const ours = ad.computer('VDI-2', { description: MARKER })
    ad.put(`CN=Printer,CN=VDI-2,${OU}`, { objectClass: 'printQueue' })
    await withDirectory(domain(), async d => {
      expect(await d.deleteComputer(plain.guid, MARKER)).toBe('deleted')
      expect(await d.deleteComputer(ours.guid, MARKER)).toBe('deleted')
    })
    expect(ad.entries.some(e => e.dn.includes('VDI-2'))).toBe(false)
    expect(ad.ops.filter(o => o.op === 'delete').map(o => o.controls)).toEqual([[], [], ['1.2.840.113556.1.4.805']])
  })

  it('is gone when it disappears in between, and refused when the directory refuses', async () => {
    const ours = ad.computer('VDI-1', { description: MARKER })
    ad.fault = op => (op === 'delete' ? 32 : undefined)
    expect(await withDirectory(domain(), d => d.deleteComputer(ours.guid, MARKER))).toBe('gone')
    ad.fault = op => (op === 'delete' ? 50 : undefined)
    expect(await failure(withDirectory(domain(), d => d.deleteComputer(ours.guid, MARKER)))).toBe('ad_refused')
  })

  it('takes a missing OU for a wrong setting, not for a computer that is gone', async () => {
    const ours = ad.computer('VDI-1', { description: MARKER })
    expect(await failure(withDirectory(domain({ computersOu: 'OU=Renamed,DC=corp,DC=test' }), d => d.deleteComputer(ours.guid, MARKER)))).toBe('ad_refused')
  })

  it('never puts something else than a GUID in a name', async () => {
    expect(await failure(withDirectory(domain(), d => d.deleteComputer(`x>,${OU}`, MARKER)))).toBe('ad_refused')
    expect(ad.ops).toEqual([])
  })
})

describe('users', () => {
  it('finds one by GUID or address, with what Windows needs', async () => {
    const alice = ad.user('alice', 'alice@corp.test')
    const found = { guid: alice.guid, sid: 'S-1-5-21-1-2-3-1104', accountName: 'alice', disabled: false }
    await withDirectory(domain(), async d => {
      expect(await d.findUser({ upn: 'Alice@Corp.test' })).toEqual(found)
      expect(await d.findUser({ guid: alice.guid })).toEqual(found)
      expect(await d.findUser({ guid: alice.guid.toUpperCase() })).toEqual(found)
    })
  })

  it('reads a SID with large parts, and a disabled account', async () => {
    ad.user('bob', 'bob@corp.test', { userAccountControl: '514', objectSid: sidBytes(21, 4294967295, 2147483648, 3, 500) })
    expect(await withDirectory(domain(), d => d.findUser({ upn: 'bob@corp.test' }))).toMatchObject({ sid: 'S-1-5-21-4294967295-2147483648-3-500', disabled: true })
  })

  it('keeps every character of an odd name as it is, with no meaning of its own', async () => {
    const odd = 'o*(d)\\d, one@corp.test'
    ad.user('alice', 'alice@corp.test')
    ad.user('odd', odd)
    await withDirectory(domain(), async d => {
      expect(await d.findUser({ upn: odd })).toMatchObject({ accountName: 'odd' })
      for (const upn of ['*', 'a*', 'alice@corp.test)(objectClass=*', '']) expect(await d.findUser({ upn })).toBeNull()
    })
  })

  it('counts two people for one address as nobody', async () => {
    for (const n of ['a1', 'a2', 'a3']) ad.user(n, 'same@corp.test')
    expect(await withDirectory(domain(), d => d.findUser({ upn: 'same@corp.test' }))).toBeNull()
  })

  it('finds nobody for an unknown GUID, a computer or something that is no GUID', async () => {
    const pc = ad.computer('VDI-1')
    await withDirectory(domain(), async d => {
      for (const guid of ['00000000-0000-0000-0000-000000000000', pc.guid, 'alice']) expect(await d.findUser({ guid })).toBeNull()
    })
  })
})

describe('the domain itself', () => {
  it('gives its names', async () => {
    expect(await withDirectory(domain(), d => d.names())).toEqual({ dnsName: 'corp.test', netbiosName: 'CORP' })
  })

  it('knows whether the OU of the desktops is there', async () => {
    expect(await withDirectory(domain(), d => d.hasComputersOu())).toBe(true)
    expect(await withDirectory(domain({ computersOu: 'OU=Nowhere,DC=corp,DC=test' }), d => d.hasComputersOu())).toBe(false)
  })

  it('signs in with the password of the domain', () => expect(ad.passwords.get(BIND_USER)).toBe(BIND_PASSWORD))
})

describe('parseDn', () => {
  it.each([
    ['ou=VDI,dc=Corp', 'OU=VDI,DC=Corp'],
    ['OU=Postes \\C3\\A0 part, DC=corp', 'OU=Postes à part,DC=corp'],
    ['OU=a\\+b\\=c\\"d\\\\e,DC=corp', 'OU=a\\+b\\=c\\"d\\\\e,DC=corp'],
  ])('reads %s', (text, out) => expect(parseDn(text)?.toString()).toBe(out))

  it.each(['', 'VDI', 'OU=', '=x', 'OU=a,,DC=b', 'OU=a,', 'OU=a+CN=b,DC=c', 'OU="a",DC=c', 'OU=a\\', 'OU=a;DC=b', 'OU=a\nb,DC=c', 'OU=<x>,DC=c', 'OU=\\FF,DC=c'])('refuses %j', text => {
    expect(parseDn(text)).toBeNull()
  })
})

describe('ouInDomain', () => {
  it.each(['OU=VDI,DC=corp,DC=test', 'CN=Computers,dc=Corp,dc=TEST', 'OU=a,OU=b,DC=corp,DC=test'])('takes %s', ou => expect(ouInDomain(ou, 'corp.test')).toBe(true))

  it.each([
    ['the domain itself', 'DC=corp,DC=test'],
    ['another domain', 'OU=VDI,DC=other,DC=test'],
    ['a child domain', 'OU=VDI,DC=eu,DC=corp,DC=test'],
    ['a parent domain', 'OU=VDI,DC=test'],
    ['no domain', 'OU=VDI'],
    ['no name at all', 'corp.test'],
  ])('refuses %s', (_what, ou) => expect(ouInDomain(ou, 'corp.test')).toBe(false))
})

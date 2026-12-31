/**
 * roadmap#285: the domain account a user opens their desktop with. The directory
 * is a small one over real LDAPS, the rows are real, and the Remote Desktop
 * users of the desktop are a fake group that follows the rules of the script.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { desktop, pool, resetVdi } from '@/app/api/v1/vdi/__tests__/vdiFixtures'
import { prismaTest } from '@/__tests__/setup/prisma-test'

const allowDomainUser = vi.hoisted(() => vi.fn<(...a: any[]) => Promise<any>>())
vi.hoisted(() => { process.env.APP_SECRET ||= 'domain-account-test' })
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))
vi.mock('./windowsGuest', () => ({ AGENT_SILENT: 'agent_silent', CHANNEL_DOWN: /^channel: /, LOCAL_TWIN: 'local_twin', allowDomainUser }))

const { BIND_PASSWORD, DIRECTORY_TEXT, FakeDirectory, makeAuthority, makeCertificate, sidBytes, testDomain } = await import('./__tests__/fakeDirectory')
const { encryptSecret } = await import('@/lib/crypto/secret')
const { _impl: clock } = await import('./desktopAddress')
const { _impl: limits, domainAccountOf, DomainAccountRefusal, letDomainUserIn } = await import('./domainAccount')
const { _resetTraces } = await import('./log')

const ad = new FakeDirectory()
let caPem = ''
let log: any
const never = new AbortController().signal
const GUID = '6f1d5a52-7f0e-4c57-9d1c-0a8b3c2d1e4f'
const SID = 'S-1-5-21-1-2-3-1104'
const OTHER_SID = 'S-1-5-21-1-2-3-2000'

beforeAll(async () => {
  const ca = await makeAuthority('Corp CA')
  caPem = ca.pem
  await ad.listen('dc1.corp.test', await makeCertificate(ca, 'dc1.corp.test'))
  ad.hook({ connectTimeout: 1_000, timeout: 5_000 })
})
afterAll(() => ad.close())
beforeEach(async () => {
  ad.reset()
  _resetTraces()
  log = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(clock, 'sleep').mockResolvedValue(undefined)
  await resetVdi()
  await prismaTest.vdiDomain.create({ data: { id: 'dom1', name: 'Corp', netbiosName: 'CORP', ...testDomain(caPem) } })
  await pool({ protocols: ['rdp'], domainId: 'dom1' })
})
afterEach(() => {
  const said = log.mock.calls.flat().join('\n')
  vi.restoreAllMocks()
  for (const text of [BIND_PASSWORD, DIRECTORY_TEXT, 'alice']) expect(said).not.toContain(text)
})

const alice = () => prismaTest.vdiUser.findUniqueOrThrow({ where: { id: 'alice' } })
const known = async () => { await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { subject: GUID } }) }
const find = async (signal = never) => domainAccountOf({ domainId: 'dom1' }, await alice(), signal)
const refusal = async (signal?: AbortSignal) => {
  const e: any = await find(signal).then(() => null, (x: unknown) => x)
  expect(e).toBeInstanceOf(DomainAccountRefusal)
  return [e.status, e.code]
}

describe('domainAccountOf', () => {
  it('finds a user of the directory by GUID, under the name and in the place they have now', async () => {
    await known()
    const person = ad.put('CN=Alice,CN=Users,DC=corp,DC=test', { objectClass: 'user', sAMAccountName: 'alice', userPrincipalName: 'alice@x.test', userAccountControl: '512', objectSid: sidBytes(21, 1, 2, 3, 1104) }, GUID)
    expect(await find()).toEqual({ guid: GUID, sid: SID, accountName: 'alice', disabled: false, domain: { name: 'Corp', dnsName: 'corp.test' } })
    person.dn = 'CN=Alice Martin,OU=Servers,DC=corp,DC=test'
    Object.assign(person.attrs, { samaccountname: [Buffer.from('amartin')], userprincipalname: [Buffer.from('a.martin@x.test')] })
    // Somebody else took the old address.
    ad.user('alice', 'alice@x.test', { objectSid: sidBytes(21, 1, 2, 3, 2000) })
    expect(await find()).toMatchObject({ sid: SID, accountName: 'amartin' })
    // One sign-in each, whatever is looked for.
    expect(ad.binds).toHaveLength(2)
  })

  it('refuses a disabled account, found by GUID or by address', async () => {
    const person = ad.user('alice', 'alice@x.test', { userAccountControl: '514' })
    expect(await refusal()).toEqual([409, 'windows_account_disabled'])
    await known()
    person.guid = GUID
    expect(await refusal()).toEqual([409, 'windows_account_disabled'])
  })

  it('looks for the address when the GUID is of another directory, in one sign-in', async () => {
    await known()
    ad.user('alice', 'Alice@X.test')
    expect(await find()).toMatchObject({ accountName: 'alice' })
    expect(ad.binds).toHaveLength(1)
  })

  it('never believes a GUID that is not from a directory', async () => {
    await known()
    await prismaTest.vdiRealm.update({ where: { id: 'r-default' }, data: { kind: 'oidc' } })
    ad.user('bob', 'bob@x.test').guid = GUID
    expect(await refusal()).toEqual([409, 'windows_account_not_found'])
  })

  it.each([
    ['of a realm nobody vouches for', false, true, /not marked as verified/],
    ['of a realm nobody vouches for, whose provider says nothing', false, null, /not marked as verified/],
    ['the provider says is not verified', true, false, /says that their address is not verified/],
  ])('does not believe an address %s, and says so in the log without asking the directory', async (_what, emailsVerified, emailVerified, why) => {
    await prismaTest.vdiRealm.update({ where: { id: 'r-default' }, data: { kind: 'oidc', emailsVerified } })
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { emailVerified } })
    ad.user('alice', 'alice@x.test')
    expect(await refusal()).toEqual([409, 'windows_account_not_found'])
    expect(ad.binds).toHaveLength(0)
    expect(log.mock.calls.flat().join(' ')).toMatch(why)
  })

  it.each([true, null])('believes the address of a realm an administrator vouches for, email_verified being %s', async emailVerified => {
    await prismaTest.vdiRealm.update({ where: { id: 'r-default' }, data: { kind: 'oidc' } })
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { emailVerified } })
    ad.user('alice', 'alice@x.test')
    expect(await find()).toMatchObject({ accountName: 'alice' })
  })

  it('finds by GUID whatever the addresses are worth, and does not fall back on one that is not believed', async () => {
    await known()
    await prismaTest.vdiRealm.update({ where: { id: 'r-default' }, data: { emailsVerified: false } })
    const person = ad.user('alice', 'alice@x.test')
    expect(await refusal()).toEqual([409, 'windows_account_not_found'])
    person.guid = GUID
    expect(await find()).toMatchObject({ accountName: 'alice' })
  })

  it('finds nobody for an unknown address, one that two accounts share, or none at all', async () => {
    expect(await refusal()).toEqual([409, 'windows_account_not_found'])
    ad.user('alice', 'alice@x.test')
    ad.user('alice2', 'alice@x.test')
    expect(await refusal()).toEqual([409, 'windows_account_not_found'])
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { email: '' } })
    expect(await refusal()).toEqual([409, 'windows_account_not_found'])
  })

  it('takes no neighbour of the address: a directory compares without accents', async () => {
    ad.user('alice', 'àlice@x.test')
    expect(await refusal()).toEqual([409, 'windows_account_not_found'])
    ad.user('alice2', 'ALICE@x.test', { objectSid: sidBytes(21, 1, 2, 3, 2000) })
    expect(await find()).toMatchObject({ accountName: 'alice2', sid: OTHER_SID })
  })

  it('refuses a name that is longer than the contract of the portal', async () => {
    ad.user('a'.repeat(21), 'alice@x.test')
    expect(await refusal()).toEqual([502, 'windows_account_failed'])
  })

  it.each([['off', 'hello', 'cut'], ['refusing to answer', 'search', 50]] as const)('says domain_unavailable for a directory that is %s, the code in the log only, once', async (_what, op, fault) => {
    ad.fault = o => (o === op ? fault : undefined)
    for (let i = 0; i < 2; i++) expect(await refusal()).toEqual([503, 'domain_unavailable'])
    expect(log.mock.calls.flat()).toEqual([expect.stringMatching(/domain dom1.*ad_(unreachable|refused)$/)])
  })

  it('does not wait for a silent directory more than its time, nor for a caller that has left', async () => {
    ad.user('alice', 'alice@x.test')
    ad.fault = op => (op === 'search' ? 'mute' : undefined)
    limits.directoryLimitMs = 300
    const from = Date.now()
    expect(await refusal()).toEqual([503, 'domain_unavailable'])
    expect(Date.now() - from).toBeLessThan(3_000)
    expect(log).toHaveBeenCalledTimes(1)
    log.mockClear()
    expect(await refusal(AbortSignal.abort())).toEqual([503, 'domain_unavailable'])
    expect(log).not.toHaveBeenCalled()
  })
  afterEach(() => { limits.directoryLimitMs = 10_000 })

  it('costs a refused service account one try, whoever clicks', async () => {
    await prismaTest.vdiDomain.update({ where: { id: 'dom1' }, data: { bindPasswordEnc: encryptSecret('wrong') } })
    expect(await Promise.all([refusal(), refusal(), refusal()])).toEqual(Array(3).fill([503, 'domain_unavailable']))
    expect(await refusal()).toEqual([503, 'domain_unavailable'])
    expect(ad.binds).toHaveLength(1)
  })
})

describe('letDomainUserIn', () => {
  const target = { conn: { id: 'c1' }, node: 'pve1', vmid: 28601 } as any
  const ALICE = { guid: GUID, sid: SID, accountName: 'alice', disabled: false, domain: { name: 'Corp', dnsName: 'corp.test' } }
  const row = () => prismaTest.vdiDesktop.findUniqueOrThrow({ where: { id: 'd1' } })
  const letIn = async (account = ALICE, signal = never) => letDomainUserIn({ id: 'd1' }, await alice(), account, target, signal, journal)
  /** What the audit is told of the group. */
  const journal = vi.fn<(change: any) => Promise<void>>()
  /** The Remote Desktop users of the desktop. */
  let group: Set<string>
  /** Members whose SID Windows does not give. */
  let hidden: Set<string>
  const asWindowsDoes = async (_t: unknown, i: any) => {
    if (i.previousSid) group.delete(i.previousSid)
    if (group.has(i.sid) && !hidden.has(i.sid)) return { ok: true, member: 'there' }
    if (!i.claimed) return { ok: true, member: 'absent' }
    if (group.has(i.sid)) return { ok: true, member: 'hidden' }
    group.add(i.sid)
    return { ok: true, member: 'added' }
  }

  beforeEach(async () => {
    group = new Set()
    hidden = new Set()
    journal.mockReset().mockResolvedValue(undefined)
    allowDomainUser.mockReset().mockImplementation(asWindowsDoes)
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
  })

  it('claims the account in the row before Windows gets it, and never makes a password', async () => {
    let during: any
    allowDomainUser.mockImplementation(async (t, i) => { if (i.claimed) during = await row(); return asWindowsDoes(t, i) })
    expect(await letIn()).toEqual({ ok: true })
    expect([...group]).toEqual([SID])
    expect(during).toMatchObject({ windowsAccount: null, windowsAccountSid: SID })
    expect(journal.mock.calls).toEqual([[{ added: true, replacedSid: null }]])
    expect(await row()).toMatchObject({ windowsAccount: 'alice', windowsAccountSid: SID, windowsPasswordEnc: null })
    expect(allowDomainUser.mock.calls[0].slice(0, 2)).toEqual([target, { domain: 'corp.test', sid: SID, accountName: 'alice', previousSid: null, claimed: false }])
  })

  it('asks Windows once afterwards, removes nothing, and follows a new name', async () => {
    await letIn()
    allowDomainUser.mockClear()
    journal.mockClear()
    expect(await letIn({ ...ALICE, accountName: 'amartin' })).toEqual({ ok: true })
    expect(allowDomainUser.mock.calls.map(c => c[1])).toEqual([{ domain: 'corp.test', sid: SID, accountName: 'amartin', previousSid: null, claimed: true }])
    expect(await row()).toMatchObject({ windowsAccount: 'amartin', windowsAccountSid: SID })
    expect(journal).not.toHaveBeenCalled()
  })

  it('puts back an account taken out of the group from inside', async () => {
    await letIn()
    group.clear()
    expect(await letIn()).toEqual({ ok: true })
    expect([...group]).toEqual([SID])
    expect(journal).toHaveBeenCalledTimes(2)
  })

  it('removes the account it had let in before, and no other', async () => {
    group.add('S-1-5-21-1-2-3-500')
    await letIn({ ...ALICE, sid: OTHER_SID })
    journal.mockClear()
    expect(await letIn()).toEqual({ ok: true })
    expect(journal.mock.calls).toEqual([[{ added: true, replacedSid: OTHER_SID }]])
    expect([...group]).toEqual(['S-1-5-21-1-2-3-500', SID])
    expect((await row()).windowsAccountSid).toBe(SID)
  })

  it('does not claim an account an administrator had added: it stays when somebody else comes', async () => {
    group.add(SID)
    expect(await letIn()).toEqual({ ok: true })
    expect(await row()).toMatchObject({ windowsAccount: 'alice', windowsAccountSid: null })
    expect(journal).not.toHaveBeenCalled()
    await letIn({ ...ALICE, sid: OTHER_SID, accountName: 'bob' })
    expect([...group]).toEqual([SID, OTHER_SID])
  })

  it('nor one whose SID could not be read, which it finds there when it adds it', async () => {
    group.add(SID)
    hidden.add(SID)
    for (let i = 0; i < 2; i++) {
      expect(await letIn()).toEqual({ ok: true })
      expect(await row()).toMatchObject({ windowsAccount: 'alice', windowsAccountSid: null })
    }
    expect(journal).not.toHaveBeenCalled()
    await letIn({ ...ALICE, sid: OTHER_SID })
    expect([...group]).toEqual([SID, OTHER_SID])
  })

  it('but one it had let in stays its own when its SID cannot be read for once', async () => {
    await letIn()
    journal.mockClear()
    hidden.add(SID)
    expect(await letIn()).toEqual({ ok: true })
    expect(await row()).toMatchObject({ windowsAccount: 'alice', windowsAccountSid: SID })
    expect(journal).not.toHaveBeenCalled()
  })

  it('leaves an addition to the ProxCenter that recorded it first: the audit is told once', async () => {
    allowDomainUser.mockImplementation(async (t, i) => {
      const r = await asWindowsDoes(t, i)
      if (r.member === 'added') await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { windowsAccount: 'alice' } })
      return r
    })
    expect(await letIn()).toEqual({ ok: true })
    expect(journal).not.toHaveBeenCalled()
  })

  it('tells the audit once of an addition whose answer came too late, at the next connection', async () => {
    const time = new AbortController()
    allowDomainUser.mockImplementation(async (t, i) => {
      const r = await asWindowsDoes(t, i)
      if (i.claimed) { time.abort(); throw new Error('Cancelled') }
      return r
    })
    expect(await letIn(ALICE, time.signal)).toEqual({ ok: false, code: 'slow' })
    expect(journal).not.toHaveBeenCalled()
    allowDomainUser.mockImplementation(asWindowsDoes)
    for (let i = 0; i < 2; i++) expect(await letIn()).toEqual({ ok: true })
    expect(journal.mock.calls).toEqual([[{ added: true, replacedSid: null }]])
  })

  it('tells it of an account put out when the new one could not be let in', async () => {
    await letIn({ ...ALICE, sid: OTHER_SID })
    journal.mockClear()
    allowDomainUser.mockImplementation(async (t, i) => (i.claimed ? { ok: false, detail: 'allow: AccessDenied 0x80070005' } : asWindowsDoes(t, i)))
    expect(await letIn()).toEqual({ ok: false, code: 'windows_account_failed' })
    expect([...group]).toEqual([])
    expect(journal.mock.calls).toEqual([[{ added: false, replacedSid: OTHER_SID }]])
  })

  it('still knows an account as its own when the answer that added it was lost', async () => {
    allowDomainUser.mockImplementation(async (t, i) => {
      const r = await asWindowsDoes(t, i)
      if (i.claimed) throw new Error('ProxCenter died')
      return r
    })
    expect(await letIn()).toEqual({ ok: false, code: 'windows_account_failed' })
    allowDomainUser.mockImplementation(asWindowsDoes)
    expect(await letIn()).toEqual({ ok: true })
    expect((await row()).windowsAccountSid).toBe(SID)
    await letIn({ ...ALICE, sid: OTHER_SID })
    expect([...group]).toEqual([OTHER_SID])
  })

  it('looks again when another ProxCenter was first', async () => {
    allowDomainUser.mockImplementationOnce(async () => {
      // The other one, whole, between our question and our record.
      group.add(SID)
      await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { windowsAccount: 'alice', windowsAccountSid: SID } })
      return { ok: true, member: 'there' }
    })
    expect(await letIn()).toEqual({ ok: true })
    expect((await row()).windowsAccountSid).toBe(SID)
    expect(journal).not.toHaveBeenCalled()
  })

  it('does not take for an administrator\'s an account another ProxCenter is letting in', async () => {
    allowDomainUser.mockImplementationOnce(async () => {
      // The other one has claimed it and added it, and has no answer yet.
      group.add(SID)
      await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { windowsAccountSid: SID } })
      return { ok: true, member: 'there' }
    })
    expect(await letIn()).toEqual({ ok: true })
    expect(await row()).toMatchObject({ windowsAccount: 'alice', windowsAccountSid: SID })
    expect(journal.mock.calls).toEqual([[{ added: true, replacedSid: null }]])
  })

  it('says which refusal it is, the detail in the log only', async () => {
    allowDomainUser.mockResolvedValueOnce({ ok: false, detail: 'local_twin' })
    expect(await letIn()).toEqual({ ok: false, code: 'windows_account_local_twin' })
    allowDomainUser.mockResolvedValueOnce({ ok: false, detail: 'domain: other_domain 0x80131501' })
    expect(await letIn()).toEqual({ ok: false, code: 'windows_account_failed' })
    expect(log.mock.calls.flat().join()).toContain('other_domain')
    expect(await row()).toMatchObject({ windowsAccount: null, windowsAccountSid: null })
  })

  it('says when the desktop does not reach its domain, with one line for all the tries: nothing is claimed, and nobody loses their place', async () => {
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { windowsAccount: 'bob', windowsAccountSid: OTHER_SID } })
    allowDomainUser.mockResolvedValue({ ok: false, detail: 'channel: win32_1311 0x80131501' })
    for (let i = 0; i < 3; i++) expect(await letIn()).toEqual({ ok: false, code: 'windows_domain_unreachable' })
    expect(log.mock.calls.flat().filter((line: string) => /desktop d1 \(VMID 28601\).*win32_1311/.test(line))).toHaveLength(1)
    expect(await row()).toMatchObject({ windowsAccount: 'bob', windowsAccountSid: OTHER_SID })
    expect(journal).not.toHaveBeenCalled()
  })

  it('asks again while the agent is silent or Proxmox is cut, and is slow once its time is over', async () => {
    allowDomainUser.mockResolvedValueOnce({ ok: false, detail: 'agent_silent' }).mockRejectedValueOnce(new Error('PVE 596 /x: Connection timed out'))
    expect(await letIn()).toEqual({ ok: true })
    const time = new AbortController()
    allowDomainUser.mockImplementation(async () => { time.abort(); return { ok: false, detail: 'agent_silent' } })
    expect(await letIn(ALICE, time.signal)).toEqual({ ok: false, code: 'slow' })
  })

  it('lets nobody in when the desktop was released meanwhile', async () => {
    allowDomainUser.mockImplementationOnce(async (t, i) => {
      await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { state: 'deleting', assignedVdiUserId: null } })
      return asWindowsDoes(t, i)
    })
    expect(await letIn()).toEqual({ ok: false, code: 'windows_account_failed' })
    expect([...group]).toEqual([])
  })
})

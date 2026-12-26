/**
 * roadmap#285: the automatic Windows account of a desktop, against the real
 * rows and a Windows that keeps its accounts, as the script does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { desktop, pool, resetVdi } from '@/app/api/v1/vdi/__tests__/vdiFixtures'
import { prismaTest } from '@/__tests__/setup/prisma-test'

const ensureAccount = vi.hoisted(() => vi.fn<(...a: any[]) => Promise<any>>())
const ensureLinuxAccount = vi.hoisted(() => vi.fn<(...a: any[]) => Promise<any>>())
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))
vi.mock('./windowsGuest', () => ({ AGENT_SILENT: 'agent_silent', ensureAccount }))
vi.mock('./linuxGuest', async original => ({ ...(await original<object>()), ensureLinuxAccount }))

const { decryptSecret, encryptSecret } = await import('@/lib/crypto/secret')
const { _impl } = await import('./desktopAddress')
const { ensureDesktopAccount } = await import('./windowsAccount')

const target = { conn: { id: 'c1' }, node: 'pve1', vmid: 28601 } as any
const row = () => prismaTest.vdiDesktop.findUniqueOrThrow({ where: { id: 'd1' } })
const user = () => prismaTest.vdiUser.findUniqueOrThrow({ where: { id: 'alice' } })
const never = new AbortController().signal
const SID = 'S-1-5-21-1-2-3'
const ensure = async (signal: AbortSignal = never) => ensureDesktopAccount({ id: 'd1', machineSid: SID }, await user(), target, true, signal)

/** The accounts of the desktop's Windows, by marker. */
const windows = new Map<string, { name: string; password: string }>()
const asWindowsDoes = async (_t: unknown, i: any) => {
  const known = windows.get(i.marker)
  if (known && i.resetPassword) known.password = i.password
  if (!known) windows.set(i.marker, { name: i.names[0], password: i.password })
  return { ok: true, name: windows.get(i.marker)!.name }
}
let log: any

beforeEach(async () => {
  process.env.APP_SECRET = 'test-secret'
  windows.clear()
  ensureAccount.mockReset().mockImplementation(asWindowsDoes)
  ensureLinuxAccount.mockReset().mockImplementation(async (_t, i) => ({ ok: true, name: i.storedName ?? i.names[0], signedOut: false }))
  vi.spyOn(_impl, 'sleep').mockResolvedValue(undefined)
  log = vi.spyOn(console, 'error').mockImplementation(() => {})
  await resetVdi()
  await pool({ protocols: ['rdp'], desktopNetworks: ['10.42.0.0/24'] })
  await prismaTest.connection.update({ where: { id: 'c1' }, data: { apiTokenEnc: encryptSecret('token') } })
  await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
})
afterEach(() => { vi.restoreAllMocks() })

const MARKER = 'ProxCenter VDI d1'

describe('ensureDesktopAccount', () => {
  it('stores the encrypted password before it asks Windows, the name after', async () => {
    let during: any
    ensureAccount.mockImplementation(async (t, i) => { during = await row(); return asWindowsDoes(t, i) })
    expect(await ensure()).toEqual({ ok: true })
    expect(during.windowsAccount).toBeNull()
    const { password } = windows.get(MARKER)!
    expect(password).toHaveLength(32)
    expect(during.windowsPasswordEnc).not.toContain(password)
    expect(decryptSecret(during.windowsPasswordEnc)).toBe(password)
    expect(await row()).toMatchObject({ windowsAccount: 'alice', windowsPasswordEnc: during.windowsPasswordEnc })
    expect(ensureAccount.mock.calls[0].slice(0, 2)).toEqual([target, { marker: MARKER, names: expect.arrayContaining(['alice', 'alice-2', 'user']), fullName: 'ALICE', password, resetPassword: true, storedName: null }])
  })

  it('a stored account: one call, no new password, no reset; and a deleted one is made again with the same password', async () => {
    await ensure()
    const before = await row()
    const { password } = windows.get(MARKER)!
    windows.clear()
    ensureAccount.mockClear()
    expect(await ensure()).toEqual({ ok: true })
    expect(ensureAccount).toHaveBeenCalledTimes(1)
    expect(ensureAccount.mock.calls[0][1].resetPassword).toBe(false)
    expect(windows.get(MARKER)!.password).toBe(password)
    expect((await row()).windowsPasswordEnc).toBe(before.windowsPasswordEnc)
  })

  it('a death between the account made in Windows and its name stored: the next call opens the same account with the stored password', async () => {
    ensureAccount.mockImplementationOnce(async (t, i) => { await asWindowsDoes(t, i); throw new Error('ProxCenter died') })
    expect(await ensure()).toEqual({ ok: false, slow: false })
    expect((await row()).windowsAccount).toBeNull()
    // Whatever password the account got meanwhile.
    windows.get(MARKER)!.password = 'something-else'
    expect(await ensure()).toEqual({ ok: true })
    const r = await row()
    expect(ensureAccount.mock.calls[1][1].resetPassword).toBe(true)
    expect(windows.size).toBe(1)
    expect(r.windowsAccount).toBe('alice')
    expect(windows.get(MARKER)!.password).toBe(decryptSecret(r.windowsPasswordEnc!))
  })

  it('tells Windows which name it knows, also when a password that cannot be read is replaced', async () => {
    await ensure()
    ensureAccount.mockClear()
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { email: 'a.martin@x.test' } })
    expect(await ensure()).toEqual({ ok: true })
    expect(ensureAccount.mock.calls[0][1]).toMatchObject({ storedName: 'alice', resetPassword: false })
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { windowsPasswordEnc: 'lost' } })
    expect(await ensure()).toEqual({ ok: true })
    expect(ensureAccount.mock.calls[1][1]).toMatchObject({ storedName: 'alice', resetPassword: true })
    expect((await row()).windowsAccount).toBe('alice')
  })

  it('still knows its account when the call that replaced a lost password was cut short, and the user was renamed', async () => {
    await ensure()
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { windowsPasswordEnc: 'lost' } })
    ensureAccount.mockRejectedValueOnce(new Error('ProxCenter died'))
    expect((await ensure()).ok).toBe(false)
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { email: 'a.martin@x.test', displayName: 'A. Martin' } })
    ensureAccount.mockClear()
    expect(await ensure()).toEqual({ ok: true })
    expect(ensureAccount.mock.calls[0][1].storedName).toBe('alice')
    expect((await row()).windowsAccount).toBe('alice')
  })

  it('asks again, with the same arguments, while the agent is silent', async () => {
    ensureAccount.mockResolvedValueOnce({ ok: false, detail: 'agent_silent' }).mockResolvedValueOnce({ ok: false, detail: 'agent_silent' })
    expect(await ensure()).toEqual({ ok: true })
    const calls = ensureAccount.mock.calls.map(c => c[1])
    expect(calls).toHaveLength(3)
    expect(calls[1]).toEqual(calls[0])
    expect(calls[2]).toEqual(calls[0])
  })

  it('is slow, not failed, when the time runs out on a silent agent or in the middle of a call', async () => {
    const time = new AbortController()
    ensureAccount.mockImplementation(async () => { if (ensureAccount.mock.calls.length === 2) time.abort(); return { ok: false, detail: 'agent_silent' } })
    expect(await ensure(time.signal)).toEqual({ ok: false, slow: true })
    expect(ensureAccount).toHaveBeenCalledTimes(2)

    const cut = new AbortController()
    ensureAccount.mockImplementation(async () => { cut.abort(); throw new Error('Cancelled') })
    expect(await ensure(cut.signal)).toEqual({ ok: false, slow: true })
  })

  it.each([
    'The operation was aborted due to timeout', 'PVE 596 /nodes/pve1/qemu/28601/agent/exec: Connection timed out', 'PVE 500 /x: got no worker upid', 'read ECONNRESET',
    'other side closed', 'connect ECONNREFUSED 10.0.0.1:8006', 'Connect Timeout Error (attempted address: 10.0.0.1:8006, timeout: 5000ms)', 'getaddrinfo EAI_AGAIN pve1',
  ])('asks again, after a log line, when Proxmox did not answer: %s', async text => {
    ensureAccount.mockRejectedValueOnce(new Error(text))
    expect(await ensure()).toEqual({ ok: true })
    expect(ensureAccount.mock.calls[1][1]).toEqual(ensureAccount.mock.calls[0][1])
    expect(_impl.sleep).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledTimes(1)
  })

  it('is slow, not failed, when Proxmox does not answer until the time runs out, and says it in the log once', async () => {
    const time = new AbortController()
    ensureAccount.mockImplementation(async () => { if (ensureAccount.mock.calls.length === 4) time.abort(); throw new Error('PVE 596 /x: Connection timed out') })
    expect(await ensure(time.signal)).toEqual({ ok: false, slow: true })
    expect(log).toHaveBeenCalledTimes(1)
  })

  it.each(['PVE 400 /x: Parameter verification failed: timeout', 'PVE 403 /x: Permission check failed', 'Proxmox refused the guest command', 'The license excludes this connection'])(
    'does not ask again after an answer: %s', async text => {
      ensureAccount.mockRejectedValue(new Error(text))
      expect(await ensure()).toEqual({ ok: false, slow: false })
      expect(ensureAccount).toHaveBeenCalledTimes(1)
    })

  it('a refusal of Windows or of Proxmox fails at once, its detail in the log and never the password', async () => {
    ensureAccount.mockResolvedValueOnce({ ok: false, detail: 'create: no_free_name' })
    expect(await ensure()).toEqual({ ok: false, slow: false })
    ensureAccount.mockRejectedValueOnce(new Error('PVE 403 permission denied'))
    expect(await ensure()).toEqual({ ok: false, slow: false })
    const logged = log.mock.calls.flat().join('\n')
    expect(logged).toContain('desktop d1')
    expect(logged).toContain('no_free_name')
    expect(logged).toContain('permission denied')
    expect(logged).not.toContain(decryptSecret((await row()).windowsPasswordEnc!))
  })

  it.each([undefined, '', 'not the secret of this ProxCenter'])('with APP_SECRET %j, never asks Windows and overwrites nothing', async secret => {
    const stored = encryptSecret('x')
    if (secret === undefined) delete process.env.APP_SECRET
    else process.env.APP_SECRET = secret
    if (!secret) {
      expect(await ensure()).toEqual({ ok: false, slow: false })
      expect((await row()).windowsPasswordEnc).toBeNull()
    }
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { windowsPasswordEnc: stored, windowsAccount: 'alice' } })
    expect(await ensure()).toEqual({ ok: false, slow: false })
    expect(await row()).toMatchObject({ windowsPasswordEnc: stored, windowsAccount: 'alice' })
    expect(ensureAccount).not.toHaveBeenCalled()
  })

  it('replaces a stored password it cannot read: a new one, stored first, given to the same account', async () => {
    await ensure()
    process.env.APP_SECRET = 'another-secret'
    const lost = encryptSecret('lost')
    process.env.APP_SECRET = 'test-secret'
    for (const unreadable of [lost, 'not-a-secret']) {
      await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { windowsPasswordEnc: unreadable, windowsAccount: 'alice' } })
      ensureAccount.mockClear()
      log.mockClear()
      let during: any
      ensureAccount.mockImplementationOnce(async (t, i) => { during = await row(); return asWindowsDoes(t, i) })
      expect(await ensure()).toEqual({ ok: true })
      expect(ensureAccount.mock.calls[0][1].resetPassword).toBe(true)
      expect(during.windowsAccount).toBe('alice')
      const { password } = windows.get(MARKER)!
      expect(decryptSecret(during.windowsPasswordEnc)).toBe(password)
      expect(await row()).toMatchObject({ windowsAccount: 'alice', windowsPasswordEnc: during.windowsPasswordEnc })
      expect(log).toHaveBeenCalledTimes(1)
      for (const value of [password, unreadable, during.windowsPasswordEnc]) expect(log.mock.calls.flat().join()).not.toContain(value)
    }
    expect(windows.size).toBe(1)
  })

  it('opens a desktop that may still lock, and says why in the log, in the words of our script only', async () => {
    ensureAccount.mockImplementation(async (t, i) => ({ ...(await asWindowsDoes(t, i)), lock: 'policy_0x80070005 session_0x80070020 inactivity_was_900 inactivity_restart' }))
    expect(await ensure()).toEqual({ ok: true })
    expect(log).toHaveBeenCalledTimes(1)
    const said = () => log.mock.calls.flat().join(' ')
    expect(said()).toContain('desktop d1')
    expect(said()).toContain('policy_0x80070005 session_0x80070020 inactivity_was_900 inactivity_restart')
    for (const lock of ['lock_kept_in_domain', 'policy_damaged']) {
      ensureAccount.mockImplementationOnce(async (t, i) => ({ ...(await asWindowsDoes(t, i)), lock }))
      expect(await ensure()).toEqual({ ok: true })
      expect(said()).toContain(lock)
    }
    log.mockClear()
    for (const lock of ['mallory was here', 'policy_0x80070005\nforged line', 'policy_0x80070005 other', 'inactivity_was_900s']) {
      ensureAccount.mockImplementationOnce(async (t, i) => ({ ...(await asWindowsDoes(t, i)), lock }))
      expect(await ensure()).toEqual({ ok: true })
    }
    expect(log).toHaveBeenCalledTimes(4)
    expect(said()).not.toMatch(/mallory|forged|other|900/)
  })

  it('does nothing in a desktop that is no longer the user\'s, and stores no name in one released meanwhile', async () => {
    ensureAccount.mockImplementationOnce(async (t, i) => {
      await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { state: 'deleting', assignedVdiUserId: null } })
      return asWindowsDoes(t, i)
    })
    expect(await ensure()).toEqual({ ok: false, slow: false })
    expect((await row()).windowsAccount).toBeNull()
    expect(await ensure()).toEqual({ ok: false, slow: false })
    expect(ensureAccount).toHaveBeenCalledTimes(1)
  })

  it('keeps the password another process stored between its read and its own', async () => {
    const table = prismaTest.vdiDesktop
    const updateMany = table.updateMany.bind(table)
    const theirs = encryptSecret('stored-by-the-other-one')
    vi.spyOn(table, 'updateMany').mockImplementationOnce((async (args: any) => {
      await updateMany({ where: { id: 'd1' }, data: { windowsPasswordEnc: theirs } })
      return updateMany(args)
    }) as any)
    expect(await ensure()).toEqual({ ok: true })
    expect(ensureAccount.mock.calls[0][1].password).toBe('stored-by-the-other-one')
    expect((await row()).windowsPasswordEnc).toBe(theirs)
  })

  it('two processes at once agree on one password', async () => {
    expect(await Promise.all([ensure(), ensure()])).toEqual([{ ok: true }, { ok: true }])
    expect(new Set(ensureAccount.mock.calls.map(c => c[1].password)).size).toBe(1)
  })
})

describe('ensureDesktopAccount on a Linux desktop', () => {
  const MACHINE_ID = '0123456789abcdef0123456789abcdef'
  const open = async (start = true, signal = never) => ensureDesktopAccount({ id: 'd1', machineSid: MACHINE_ID }, await user(), target, start, signal)
  afterEach(() => { expect(ensureAccount).not.toHaveBeenCalled() })

  it('stores the encrypted password first, the name after, and gives the script what it needs', async () => {
    let during: any
    ensureLinuxAccount.mockImplementationOnce(async (_t, i) => { during = { ...(await row()), password: i.password }; return { ok: true, name: 'alice', signedOut: false } })
    expect(await open()).toEqual({ ok: true })
    expect(during.windowsAccount).toBeNull()
    expect(decryptSecret(during.windowsPasswordEnc)).toBe(during.password)
    expect(ensureLinuxAccount.mock.calls[0].slice(0, 2)).toEqual([target, { marker: MARKER, names: expect.arrayContaining(['alice', 'alice-2', 'user']), fullName: 'ALICE', password: during.password, storedName: null, start: true }])
    expect((await row()).windowsAccount).toBe('alice')
    // The next time: the same password, and the name it has.
    expect(await open(false)).toEqual({ ok: true })
    expect(ensureLinuxAccount.mock.calls[1][1]).toMatchObject({ password: during.password, storedName: 'alice', start: false })
  })

  it('says that the user signed out, with the name stored all the same', async () => {
    ensureLinuxAccount.mockResolvedValueOnce({ ok: true, name: 'alice', signedOut: true })
    expect(await open(false)).toEqual({ ok: false, slow: false, signedOut: true })
    expect((await row()).windowsAccount).toBe('alice')
    expect(log).not.toHaveBeenCalled()
  })

  it('asks again while the desktop is not ready, is slow when the time runs out, and fails at once on a refusal', async () => {
    ensureLinuxAccount.mockResolvedValueOnce({ ok: false, detail: 'agent_silent' })
    expect(await open()).toEqual({ ok: true })
    expect(ensureLinuxAccount).toHaveBeenCalledTimes(2)
    const time = new AbortController()
    ensureLinuxAccount.mockImplementationOnce(async () => { time.abort(); return { ok: false, detail: 'agent_silent' } })
    expect(await open(true, time.signal)).toEqual({ ok: false, slow: true })
    ensureLinuxAccount.mockResolvedValueOnce({ ok: false, detail: 'create: no_free_name 0x00000000' })
    expect(await open()).toEqual({ ok: false, slow: false })
    expect(log.mock.calls.flat().join()).toMatch(/Linux account of desktop d1 .*no_free_name/)
  })
})

it('tells why a Linux desktop was not ready when the time ran out, also in the middle of a call, but not once it went silent', async () => {
  const open = async (last: (time: AbortController) => Promise<any>) => {
    const time = new AbortController()
    ensureLinuxAccount.mockResolvedValueOnce({ ok: false, detail: 'agent_silent', why: 'wait: listener 0x00000001' }).mockImplementationOnce(() => last(time))
    return ensureDesktopAccount({ id: 'd1', machineSid: '0123456789abcdef0123456789abcdef' }, await user(), target, true, time.signal)
  }
  expect(await open(async time => { time.abort(); return { ok: false, detail: 'agent_silent', why: 'wait: session 0x00000001' } })).toEqual({ ok: false, slow: true, why: 'wait: session 0x00000001' })
  expect(await open(async time => { time.abort(); throw new Error('Cancelled') })).toEqual({ ok: false, slow: true, why: 'wait: listener 0x00000001' })
  expect(await open(async time => { time.abort(); return { ok: false, detail: 'agent_silent' } })).toEqual({ ok: false, slow: true })
})

it('runs no script in a desktop whose system was never told, nor the one of the other system', async () => {
  for (const machineSid of [null, '', 'uninitialized', 'S-1-']) {
    expect(await ensureDesktopAccount({ id: 'd1', machineSid }, await user(), target, true, never)).toEqual({ ok: false, slow: false })
  }
  expect(ensureAccount).not.toHaveBeenCalled()
  expect((await row()).windowsPasswordEnc).toBeNull()
  await ensure()
  expect(ensureAccount).toHaveBeenCalledTimes(1)
  expect(ensureLinuxAccount).not.toHaveBeenCalled()
})

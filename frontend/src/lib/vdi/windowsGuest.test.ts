/**
 * roadmap#285: what ProxCenter runs inside Windows. The guest agent is faked at
 * agentExec; the errors are the ones Proxmox writes. The scripts themselves are
 * only tried for real, in a Windows VM of the lab.
 */
import { readFileSync } from 'node:fs'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ exec: vi.fn<(...a: any[]) => Promise<any>>(), pveFetch: vi.fn<(...a: any[]) => Promise<any>>() }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: m.pveFetch }))
vi.mock('@/lib/guestFileRestore/writers/agent', async original => ({ ...(await original<object>()), agentExec: (await import('./__tests__/fakeAgent')).repeatsAsk(m.exec) }))

import { isAppAlias, isAppName, isProgramArgs, isProgramPath, PROGRAM_PATH } from './appFields'
import { ROUTE_DEADLINE_MS } from './desktopAddress'
import {
  AGENT_SILENT, allowDomainUser, changeServerMembers, CHANNEL_DOWN, closeServerSession, configureRdp, ensureAccount, joinDomain, prepareAppsServer, publishable, publishApps, readDomain, readIdentity, readPrograms, readServer, warnServerSessions,
  readStartMenu, renewMachinePassword, serverOccupied, signOutCutSessions, startSysprep, sysprepState, windowsState,
} from './windowsGuest'
import * as scripts from './windowsScripts'

const target = { conn: { id: 'c1' } as any, node: 'pve1', vmid: 28641 }
const signal = new AbortController().signal
const PASSWORD = 'pW9"\\é-32-characters-of-a-secret'
const ACCOUNT = { marker: 'ProxCenter VDI d1', names: ['alice', 'alice-2'], fullName: 'Alice 소영', password: PASSWORD, resetPassword: true, storedName: null }
const SID = 'S-1-5-21-2987437401-4163255809-3708955113'
const FINGERPRINT = `sha256:${Array(32).fill('0a').join(':')}`
const IDENTITY = { ok: true, computerName: 'VDI-1', machineSid: SID, certFingerprint: FINGERPRINT, rdpListening: true }
const JOIN = { domain: 'corp.test', controller: 'dc1.corp.test', password: PASSWORD }
const RENEW = { domain: 'corp.test', controller: 'dc1.corp.test' }
const ALLOW = { domain: 'corp.test', sid: `${SID}-1104`, accountName: 'alice', previousSid: null as string | null, claimed: false }
const MEMBER = { ok: true, computerName: 'VDI-1', joined: true, domain: 'corp.test', channel: true }
const READY = { ok: true, ready: true, edition: 'ServerStandardEval', build: 26100, domainJoined: false, bitlocker: false }

const LICENSE = { licenseServer: 'lic.corp.test' as string | null, appsSignOutMinutes: 1 as number | null }
/** What the script gets of it. */
const DELAYS = { appsSignOutMs: 60_000 }
const ALICE = { id: 2, sid: `${SID}-1104`, account: 'CORP\\alice', connected: true }
const BOB = { id: 3, sid: `${SID}-1105`, account: 'CORP\\bob', connected: false }
const SERVER = { sessions: [ALICE, BOB], trialDays: 119 as number | null, roleInService: true, overridden: [] as string[], welcomeMessage: false }

/** A PNG by its first bytes, `size` bytes long. */
const png = (size: number) => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(size - 8, 7)]).toString('base64')
const PAINT = { name: 'Paint 그림판', path: 'C:\\Windows\\system32\\mspaint.exe', args: null as string | null, identity: 'Microsoft.Paint' as string | null, icon: png(900) as string | null }
const ERP = { alias: 'pxc-0a1b2c3d4e5f', name: 'ERP', path: 'C:\\Program Files (x86)\\ERP 9\\erp.exe', args: '/company "Acme & Co"' as string | null }
const NOTES = { alias: 'pxc-ffeeddccbbaa', name: 'Notes', path: 'D:\\notes.exe', args: null as string | null }
/** Milliseconds: more than 32 bits. */
const REVISION = 1_798_452_000_123
const CHANGE = { domain: 'corp.test', add: [{ sid: `${SID}-1104`, accountName: 'alice' }, { sid: `${SID}-1105`, accountName: 'bob' }], remove: [`${SID}-1106`] }

const prints = (out: unknown, over = {}) => m.exec.mockResolvedValue({ exitcode: 0, out: `${typeof out === 'string' ? out : JSON.stringify(out)}\r\n`, err: '#< CLIXML noise', truncated: false, ...over })
const breaks = (message: string) => m.exec.mockRejectedValue(new Error(message))

/** What a script does once it has read its input, as they all do. */
const ownPart = (script: string) => script.split('[Console]::In.ReadToEnd())\n')[1]

/** Every function, called twice with values that differ. */
const WARNING = { sessions: [{ id: 2, sid: ALICE.sid }], title: 'Maintenance', text: 'Save your work' }
const CALLS: Record<string, [() => Promise<unknown>, () => Promise<unknown>]> = {
  windowsState: [() => windowsState(target, signal), () => windowsState({ ...target, vmid: 28642 }, signal)],
  configureRdp: [() => configureRdp(target, { computerName: 'vdi-1', managedAccount: true }, signal), () => configureRdp(target, { computerName: 'vdi-2', managedAccount: false }, signal)],
  readIdentity: [() => readIdentity(target, signal), () => readIdentity({ ...target, vmid: 28642 }, signal)],
  ensureAccount: [() => ensureAccount(target, ACCOUNT, signal), () => ensureAccount(target, { marker: 'other', names: ['bob'], fullName: 'Bob', password: 'another-secret', resetPassword: false, storedName: 'bob' }, signal)],
  startSysprep: [() => startSysprep(target, { adminPassword: PASSWORD }, signal), () => startSysprep(target, { adminPassword: 'another-secret' }, signal)],
  readDomain: [() => readDomain(target, 'dc1.corp.test', signal), () => readDomain({ ...target, vmid: 28642 }, null, signal)],
  joinDomain: [() => joinDomain(target, JOIN, signal), () => joinDomain(target, { domain: 'other.test', controller: 'dc9.other.test', password: 'another-secret' }, signal)],
  renewMachinePassword: [() => renewMachinePassword(target, RENEW, signal), () => renewMachinePassword(target, { domain: 'other.test', controller: null }, signal)],
  allowDomainUser: [() => allowDomainUser(target, ALLOW, signal), () => allowDomainUser(target, { domain: 'other.test', sid: `${SID}-1105`, accountName: 'bob', previousSid: `${SID}-1104`, claimed: true }, signal)],
  sysprepState: [() => sysprepState(target, signal), () => sysprepState({ ...target, vmid: 28642 }, signal)],
  prepareAppsServer: [() => prepareAppsServer(target, LICENSE, signal), () => prepareAppsServer(target, { ...LICENSE, licenseServer: null }, signal)],
  readServer: [() => readServer(target, LICENSE, signal), () => readServer(target, { ...LICENSE, licenseServer: null }, signal)],
  serverOccupied: [() => serverOccupied(target, signal), () => serverOccupied({ ...target, vmid: 28642 }, signal)],
  readStartMenu: [() => readStartMenu(target, signal), () => readStartMenu({ ...target, vmid: 28642 }, signal)],
  readPrograms: [() => readPrograms(target, { paths: [ERP.path] }, signal), () => readPrograms(target, { paths: [NOTES.path] }, signal)],
  publishApps: [() => publishApps(target, { apps: [ERP, NOTES], revision: REVISION }, signal), () => publishApps(target, { apps: [], revision: REVISION }, signal)],
  changeServerMembers: [() => changeServerMembers(target, CHANGE, signal), () => changeServerMembers(target, { domain: 'other.test', add: [], remove: [] }, signal)],
  closeServerSession: [() => closeServerSession(target, { id: 2, sid: ALICE.sid }, signal), () => closeServerSession(target, { id: 3, sid: BOB.sid }, signal)],
  signOutCutSessions: [() => signOutCutSessions(target, { afterMs: 30_000, except: [] }, signal), () => signOutCutSessions(target, { afterMs: 60_000, except: [BOB.sid] }, signal)],
  warnServerSessions: [() => warnServerSessions(target, WARNING, signal), () => warnServerSessions(target, { sessions: [{ id: 3, sid: BOB.sid }], title: 'Other', text: 'Else' }, signal)],
}
/** The functions that change something and answer `{ ok }`. */
const ACTIONS = ['configureRdp', 'ensureAccount', 'startSysprep', 'joinDomain', 'renewMachinePassword', 'allowDomainUser', 'prepareAppsServer', 'publishApps', 'changeServerMembers', 'closeServerSession', 'signOutCutSessions', 'warnServerSessions'] as const
/** Those that are given a password. */
const WITH_PASSWORD = ['ensureAccount', 'startSysprep', 'joinDomain'] as const

const SILENT = [
  'PVE 500 /nodes/pve1/qemu/28641/agent/exec: {"message":"QEMU guest agent is not running\\n","data":null}',
  "PVE 500 /x: {\"message\":\"VM 28641 qga command 'guest-exec' failed - got timeout\\n\"}",
  "PVE 500 /x: {\"message\":\"VM 28641 qga command 'guest-exec-status' failed - client closed connection\\n\"}",
  'PVE 500 /x: {"message":"unable to connect to VM 28641 qga socket - timeout after 31 retries\\n"}',
  'PVE 500 /x: {"message":"VM 28641 is not running\\n"}',
  'PVE 500 /x: {"message":"Agent error: Invalid parameter \'pid\'\\n"}',
  "PVE 500 /x: {\"message\":\"Agent error: PID lld does not exist\\n\"}",
  'Guest command timed out after 60 s',
]
const OUTAGES = ['PVE 500 /nodes/pve1/qemu/28641/agent/exec: {"message":"internal error"}', 'PVE 595 /x: no route to host', 'connect ECONNREFUSED 10.42.0.101:8006', 'Cancelled']

beforeEach(() => { m.exec.mockReset(); m.pveFetch.mockReset() })

describe('the scripts', () => {
  it.each(Object.entries(CALLS))('%s runs one constant command, its values only on standard input', async (_name, [first, second]) => {
    prints({ ok: true })
    await first()
    await second()
    const [a, b] = m.exec.mock.calls
    expect(b[1]).toEqual(a[1])
    const text = Buffer.from(a[1].at(-1), 'base64').toString('utf16le')
    for (const value of [PASSWORD, 'alice', 'vdi-1', ACCOUNT.marker, 'Alice', 'corp.test', SID, ERP.alias, 'erp.exe', 'Acme', 'notes']) expect(text).not.toContain(value)
  })

  it('read the number of the question, and repeat it in every answer', () => {
    const texts = Object.values(CALLS)
    expect(texts.length).toBeGreaterThan(15)
    for (const [name, text] of Object.entries(scripts).filter(([k, v]) => k.endsWith('_SCRIPT') && k !== 'INSTALL_ROLE_SCRIPT' && typeof v === 'string') as [string, string][]) {
      expect(text, name).toContain("if ($in) { $o['ask'] = $in['ask'] }")
      expect(text.match(/\[Console\]::In\.ReadToEnd\(\)/g), name).toHaveLength(1)
      // The number is added to a hashtable: no answer is anything else.
      for (const [, what] of text.matchAll(/^\s*Answer (\S+)/gm)) expect(['@{', '$answer'], name).toContain(what)
    }
  })

  it('ask for TLS 1.2 by name, and wait for the lock only while another run holds it', () => {
    expect(scripts.READ_IDENTITY_SCRIPT).toContain("AuthenticateAsClient('localhost', $null, 'Tls12', $false)")
    for (const s of [scripts.CONFIGURE_RDP_SCRIPT, scripts.ENSURE_ACCOUNT_SCRIPT, scripts.START_SYSPREP_SCRIPT]) expect(s).toContain('HResult -ne 0x80070020) { throw }')
  })

  // In a raw template, a backslash before it makes a value of ours a text.
  it('hold every value of ours, none by its name', () => {
    for (const [name, s] of Object.entries(scripts)) if (typeof s === 'string') expect(s, name).not.toMatch(/\$\{/)
  })

  it('fit on a Windows command line', () => {
    const commands = Object.entries(scripts).filter(([k]) => k.endsWith('_COMMAND')).map(([, c]) => c as string[])
    expect(commands).toHaveLength(23)
    // Windows stops at 32,767.
    for (const c of commands) expect(c.join(' ').length).toBeLessThan(30_000)
  })

  it('get their values as one ASCII JSON document', async () => {
    prints({ ok: true, name: 'alice' })
    await ensureAccount(target, ACCOUNT, signal)
    const input = m.exec.mock.calls[0][2] as string
    // Proxmox encodes the input byte by byte: anything else than ASCII breaks there.
    expect(input).toMatch(/^[\x20-\x7e]+$/)
    const { storedName: _ours, ...sent } = ACCOUNT
    expect(JSON.parse(input)).toEqual(sent)
  })

  it('get no input when they need none', async () => {
    prints(READY)
    await windowsState(target, signal)
    expect(m.exec.mock.calls[0][2]).toBeUndefined()
  })
})

describe('an agent that does not answer', () => {
  it('is asked for 20 s more about a script it has started', async () => {
    prints({ ok: true, name: 'alice' })
    for (const [name, [call]] of Object.entries(CALLS)) {
      m.exec.mockClear()
      await call()
      expect(m.exec.mock.calls[0][5], name).toEqual({ silenceMs: 20_000 })
    }
  })

  it.each(SILENT)('is pending, or agent_silent for an action: %s', async message => {
    breaks(message)
    expect(await windowsState(target, signal)).toEqual({ status: 'pending' })
    expect(await readIdentity(target, signal)).toEqual({ status: 'pending' })
    expect(await sysprepState(target, signal)).toEqual({ status: 'pending' })
    expect(await readDomain(target, 'dc1.corp.test', signal)).toEqual({ status: 'pending' })
    expect(await readServer(target, LICENSE, signal)).toEqual({ status: 'pending' })
    expect(await serverOccupied(target, signal)).toEqual({ status: 'pending' })
    expect(await readStartMenu(target, signal)).toEqual({ status: 'pending' })
    expect(await readPrograms(target, { paths: [ERP.path] }, signal)).toEqual({ status: 'pending' })
    for (const a of ACTIONS) expect(await CALLS[a][0](), a).toEqual({ ok: false, detail: AGENT_SILENT })
  })

  it('is also what an action says when an earlier one is still at work', async () => {
    prints({ ok: false, detail: 'lock: busy 0x80131501' })
    for (const a of ACTIONS) expect(await CALLS[a][0](), a).toEqual({ ok: false, detail: AGENT_SILENT })
  })

  it('is not what an action says of a lock it cannot open', async () => {
    const detail = 'lock: ConstructorInvokedThrowException 0x80070005'
    prints({ ok: false, detail })
    for (const a of ACTIONS) expect(await CALLS[a][0](), a).toEqual({ ok: false, detail })
  })

  it.each(OUTAGES)('is not an outage of Proxmox, which throws: %s', async message => {
    breaks(message)
    for (const [name, [call]] of Object.entries(CALLS)) await expect(call(), name).rejects.toThrow(message)
  })
})

describe('what comes back', () => {
  it.each(['', 'hello', '{"ok":true}\r\n{"ok":true}', 'noise\r\n{"ok":true}', '[]', 'null', '{"ok":"true"}'])('is a failure when it is not one JSON line: %j', async out => {
    prints(out)
    for (const a of ACTIONS) expect(await CALLS[a][0](), a).toEqual({ ok: false, detail: 'unreadable_answer' })
    expect(await windowsState(target, signal)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    expect(await readIdentity(target, signal)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    expect(await sysprepState(target, signal)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    expect(await readDomain(target, 'dc1.corp.test', signal)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    expect(await readServer(target, LICENSE, signal)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    expect(await serverOccupied(target, signal)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    expect(await readStartMenu(target, signal)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    expect(await readPrograms(target, { paths: [ERP.path] }, signal)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
  })

  it('is a failure when it was cut or the script exited badly', async () => {
    for (const over of [{ truncated: true }, { exitcode: 1 }]) {
      prints({ ok: true, name: 'alice' }, over)
      expect(await ensureAccount(target, ACCOUNT, signal)).toEqual({ ok: false, detail: 'unreadable_answer' })
    }
  })

  it('never carries the input: agent error, script detail, thrown error', async () => {
    const echoes = [PASSWORD, JSON.stringify(PASSWORD).slice(1, -1), JSON.stringify(PASSWORD).slice(1, -1).replace('é', '\\u00e9')]
    for (const echo of echoes) {
      breaks(`PVE 500 /x: {"message":"Agent error: cannot run ${echo}"}`)
      for (const a of WITH_PASSWORD) expect(await CALLS[a][0]()).toEqual({ ok: false, detail: 'agent_refused' })
      prints({ ok: false, detail: `create: ${echo}` })
      for (const a of WITH_PASSWORD) expect(await CALLS[a][0]()).toEqual({ ok: false, detail: 'script_failed' })
      breaks(`PVE 400 /x: bad value ${echo}`)
      for (const a of WITH_PASSWORD) {
        const e: any = await CALLS[a][0]().catch(x => x)
        expect(e).toBeInstanceOf(Error)
        expect(`${e.stack} ${e.cause}`).not.toContain(echo)
      }
    }
  })

  it('gives the detail of a failed script', async () => {
    prints({ ok: false, detail: 'create: no_free_name 0x80131501' })
    expect(await ensureAccount(target, ACCOUNT, signal)).toEqual({ ok: false, detail: 'create: no_free_name 0x80131501' })
  })
})

describe('windowsState', () => {
  it('is ready with what setup left', async () => {
    prints(READY)
    expect(await windowsState(target, signal)).toEqual({ status: 'ready', edition: 'ServerStandardEval', build: 26100, domainJoined: false, bitlocker: false })
  })

  it('is pending while setup runs', async () => {
    prints({ ok: true, ready: false })
    expect(await windowsState(target, signal)).toEqual({ status: 'pending' })
  })

  it('says why it is pending when a check failed', async () => {
    prints({ ok: false, detail: 'start: x 0x1' })
    expect(await windowsState(target, signal)).toEqual({ status: 'pending', detail: 'start: x 0x1' })
    for (const out of [{ ...READY, edition: '' }, { ...READY, bitlocker: null }]) {
      prints(out)
      expect(await windowsState(target, signal)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    }
  })

  it('asks the agent which system it is when PowerShell cannot be run', async () => {
    for (const refusal of ["Guest agent command failed, error was 'Failed to execute child process “powershell.exe” (No such file or directory)'", 'Command guest-exec has been disabled: the command is not allowed']) {
      breaks(`PVE 500 /x: {"message":"Agent error: ${refusal}"}`)
      m.pveFetch.mockResolvedValue({ result: { id: 'debian' } })
      expect(await windowsState(target, signal)).toEqual({ status: 'not_windows' })
      expect(m.pveFetch.mock.calls[0][1]).toBe('/nodes/pve1/qemu/28641/agent/get-osinfo')
      const refused = { status: 'pending', detail: 'agent_refused' }
      m.pveFetch.mockResolvedValue({ result: { id: 'mswindows' } })
      expect(await windowsState(target, signal)).toEqual(refused)
      expect(await readIdentity(target, signal)).toEqual(refused)
      m.pveFetch.mockResolvedValue({ result: {} })
      expect(await windowsState(target, signal)).toEqual(refused)
      m.pveFetch.mockRejectedValue(new Error('PVE 500 /x: {"message":"QEMU guest agent is not running"}'))
      expect(await windowsState(target, signal)).toEqual(refused)
      m.pveFetch.mockRejectedValue(new Error('PVE 595 /x: no route to host'))
      await expect(windowsState(target, signal)).rejects.toThrow('595')
    }
  })
})

describe('configureRdp', () => {
  it('answers ok', async () => {
    prints({ ok: true })
    expect(await configureRdp(target, { computerName: 'vdi-1', managedAccount: true }, signal)).toEqual({ ok: true })
  })

  it('says to Windows whether ProxCenter manages the account of its user', async () => {
    prints({ ok: true })
    for (const managedAccount of [true, false]) await configureRdp(target, { computerName: 'vdi-1', managedAccount }, signal)
    expect(m.exec.mock.calls.map(c => JSON.parse(c[2]))).toEqual([{ computerName: 'vdi-1', managedAccount: true }, { computerName: 'vdi-1', managedAccount: false }])
  })

  it('passes on what it could not tidy up, done all the same', async () => {
    prints({ ok: true, warning: 'old_key_not_deleted' })
    expect(await configureRdp(target, { computerName: 'vdi-1', managedAccount: true }, signal)).toEqual({ ok: true, warning: 'old_key_not_deleted' })
  })

  it('says it in the words of the script only', async () => {
    for (const warning of ['lock_kept_in_domain', 'old_key_not_deleted inactivity_was_900', 'domain_0x80041003']) {
      prints({ ok: true, warning })
      expect(await configureRdp(target, { computerName: 'vdi-1', managedAccount: true }, signal)).toEqual({ ok: true, warning })
    }
    for (const warning of ['mallory was here', 'old_key_not_deleted\nforged line', 'inactivity_was_', 'inactivity_was_12345678901', '']) {
      prints({ ok: true, warning })
      expect(await configureRdp(target, { computerName: 'vdi-1', managedAccount: true }, signal), warning).toEqual({ ok: true, warning: 'unknown_warning' })
    }
  })

  it('runs nothing for a name Windows does not take', async () => {
    for (const computerName of ['', 'a-name-too-long1', '12345', 'vdi_1', 'vdi,O=x', '-vdi', 'vdi-']) {
      expect(await configureRdp(target, { computerName, managedAccount: true }, signal), computerName).toEqual({ ok: false, detail: 'invalid_computer_name' })
    }
    expect(m.exec).not.toHaveBeenCalled()
  })
})

describe('a desktop and its domain', () => {
  it('says whether it is a member, of which domain, and whether its secure channel is up', async () => {
    prints(MEMBER)
    expect(await readDomain(target, 'dc1.corp.test', signal)).toEqual({ status: 'ok', computerName: 'VDI-1', joined: true, domain: 'corp.test', channel: true })
    prints({ ...MEMBER, joined: false, domain: 'WORKGROUP', channel: false })
    expect(await readDomain(target, 'dc1.corp.test', signal)).toEqual({ status: 'ok', computerName: 'VDI-1', joined: false, domain: 'WORKGROUP', channel: false })
  })

  it('never reads an odd answer as a desktop that has not joined: its password would be changed', async () => {
    for (const odd of [{ joined: null }, { joined: 'false' }, { domain: '' }, { domain: 7 }, { channel: null }, { computerName: '' }]) {
      prints({ ...MEMBER, ...odd })
      expect(await readDomain(target, 'dc1.corp.test', signal), JSON.stringify(odd)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    }
    expect(scripts.READ_DOMAIN_SCRIPT).toContain('if ($system.PartOfDomain -isnot [bool]) { throw')
  })

  it.each(['lock: busy 0x80131501', 'restart: restart_pending 0x80131501'])('is not judged while a join is at work or waits for its restart: %s', async detail => {
    prints({ ok: false, detail })
    expect(await readDomain(target, 'dc1.corp.test', signal)).toEqual({ status: 'pending' })
    for (const a of ['joinDomain', 'renewMachinePassword'] as const) expect(await CALLS[a][0](), a).toEqual({ ok: false, detail: AGENT_SILENT })
  })

  it('keeps a code of what went wrong, never a text of Windows', async () => {
    for (const [detail, kept] of [
      ['join: win32_1326 0x80131501', 'join: win32_1326 0x80131501'],
      ['resolve: win32_9003 0x80131501', 'resolve: win32_9003 0x80131501'],
      ["join: Le nom d'utilisateur ou le mot de passe est incorrect", 'script_failed'],
      ['join: win32_5 0x80131501\nforged line', 'script_failed'],
    ]) {
      prints({ ok: false, detail })
      expect(await joinDomain(target, JOIN, signal)).toEqual({ ok: false, detail: kept })
      expect(await renewMachinePassword(target, RENEW, signal)).toEqual({ ok: false, detail: kept })
      expect(await readDomain(target, 'dc1.corp.test', signal)).toEqual({ status: 'pending', detail: kept })
    }
  })

  it('runs nothing for what is no domain, no controller or no password', async () => {
    for (const odd of [{ domain: '' }, { domain: 'corp.test /x' }, { controller: 'corp\\dc1.corp.test' }, { password: '' }]) {
      expect(await joinDomain(target, { ...JOIN, ...odd }, signal), JSON.stringify(odd)).toEqual({ ok: false, detail: 'invalid_input' })
    }
    for (const odd of [{ domain: '' }, { domain: 'corp.test /shutdown' }, { controller: '' }, { controller: 'dc1.corp.test /shutdown' }]) {
      expect(await renewMachinePassword(target, { ...RENEW, ...odd }, signal), JSON.stringify(odd)).toEqual({ ok: false, detail: 'invalid_input' })
    }
    for (const controller of ['', 'dc1 -Repair']) expect(await readDomain(target, controller, signal)).toEqual({ status: 'pending', detail: 'invalid_input' })
    expect(m.exec).not.toHaveBeenCalled()
  })

  const { JOIN_DOMAIN_SCRIPT: joining, READ_DOMAIN_SCRIPT: reading, RENEW_MACHINE_PASSWORD_SCRIPT: renewing } = scripts

  it('joins as the trial did, with the machine password alone, at the controller that has the computer', () => {
    expect(joining).toContain("Add-Computer -DomainName $args[0] -Server $args[1] -Credential $args[2] -Options UnsecuredJoin, PasswordPass -Force")
    expect(joining).toContain('UserName = $null')
    // Only into a SecureString: a cmdlet or a pipeline may be recorded.
    expect(joining.match(/\$in\['password'\]/g)).toHaveLength(1)
    expect(joining).toContain("foreach ($c in ([string]$in['password']).ToCharArray()) { $secret.AppendChar($c) }")
  })

  // Add-Computer asks WMI to join: the work goes on when this process ends.
  it('says before it joins that Windows has to restart, and restarts it also when the join does not end', () => {
    const at = (text: string) => { expect(joining, text).toContain(text); return joining.indexOf(text) }
    expect(at('CreateSubKey($joinRun, $true, [Microsoft.Win32.RegistryOptions]::Volatile)')).toBeLessThan(at('Add-Computer -DomainName'))
    // Only a join that ended, and was refused, leaves Windows as it was.
    expect(joining).toMatch(/if \(\$_\.Exception\.GetBaseException\(\) -isnot \[TimeoutException\]\) \{ \[Microsoft\.Win32\.Registry\]::LocalMachine\.DeleteSubKey\(\$joinRun, \$false\); throw \}/)
    expect(at('Add-Computer -DomainName')).toBeLessThan(at('/r /t 5'))
    expect(at('/r /t 5')).toBeLessThan(at('if ($late)'))
    for (const s of [joining, reading, renewing]) expect(s).toContain("if (Test-Path -LiteralPath ('HKLM:\\' + $joinRun)) { throw 'restart_pending' }")
  })

  it('takes the lock of the scripts, and ends within the time ProxCenter waits for it', async () => {
    const limits: [string, () => Promise<unknown>][] = [[joining, CALLS.joinDomain[0]], [renewing, CALLS.renewMachinePassword[0]], [reading, CALLS.readDomain[0]]]
    for (const [s, call] of limits) {
      m.exec.mockClear()
      prints({ ok: true })
      await call()
      const waits = [
        ...[...s.matchAll(/\bAsk (\d+) /g)].map(w => Number(w[1])),
        ...[...s.matchAll(/\bNltest (\d+) /g)].map(w => Number(w[1])),
        Number(/AddSeconds\((\d+)\)/.exec(s)![1]),
      ]
      expect(waits.length).toBeGreaterThan(2)
      // PowerShell itself takes seconds to start.
      expect(waits.reduce((a, b) => a + b)).toBeLessThanOrEqual(m.exec.mock.calls[0][4] / 1000 - 15)
      expect(s).toContain('.AsyncWaitHandle.WaitOne($seconds * 1000)')
      expect(s.endsWith("if ($wmi.InvocationStateInfo.State -eq 'Running') { [Environment]::Exit(0) }\nexit 0")).toBe(true)
    }
  })

  it('puts the secure channel on the controller that has the computer, changes the password of the machine, then looks at the channel', async () => {
    const at = (text: string) => { expect(renewing, text).toContain(text); return renewing.indexOf(text) }
    expect(renewing).toContain('$nltest.WaitForExit($seconds * 1000)')
    expect(at("if ($in['controller']) { Nltest 30 ('/sc_reset:' + $in['domain'] + '\\' + $in['controller']) }")).toBeLessThan(at("('/sc_change_pwd:' + $in['domain'])"))
    expect(at('/sc_change_pwd:')).toBeLessThan(at('Test-ComputerSecureChannel -Server $args[0]'))
    prints({ ok: true })
    await renewMachinePassword(target, RENEW, signal)
    await renewMachinePassword(target, { ...RENEW, controller: null }, signal)
    expect(m.exec.mock.calls.map(c => JSON.parse(c[2]))).toEqual([RENEW, { ...RENEW, controller: '' }])
  })

  it('looks at the secure channel with that controller too, or with the one Windows has', async () => {
    expect(reading).toContain('if ($args[0]) { Test-ComputerSecureChannel -Server $args[0] } else { Test-ComputerSecureChannel }')
    prints(MEMBER)
    await readDomain(target, 'dc1.corp.test', signal)
    await readDomain(target, null, signal)
    expect(m.exec.mock.calls.map(c => JSON.parse(c[2]))).toEqual([{ controller: 'dc1.corp.test' }, { controller: '' }])
  })
})

describe('allowDomainUser', () => {
  const { ALLOW_DOMAIN_USER_SCRIPT: script } = scripts
  const at = (text: string) => { expect(script, text).toContain(text); return script.indexOf(text) }

  it('says whether the account may open the desktop', async () => {
    for (const [member, claimed] of [['absent', false], ['there', false], ['there', true], ['added', true], ['hidden', true]]) {
      prints({ ok: true, member })
      expect(await allowDomainUser(target, { ...ALLOW, claimed: claimed as boolean }, signal)).toEqual({ ok: true, member })
    }
    expect(JSON.parse(m.exec.mock.calls[0][2])).toEqual({ ...ALLOW, previousSid: '' })
  })

  it('never takes an odd answer for a yes, nor a no once it had to add the account', async () => {
    for (const [member, claimed] of [[undefined, false], [true, false], ['yes', true], ['absent', true], ['added', false], ['hidden', false]]) {
      prints({ ok: true, member })
      expect(await allowDomainUser(target, { ...ALLOW, claimed: claimed as boolean }, signal)).toEqual({ ok: false, detail: 'unreadable_answer' })
    }
  })

  it('names a local account of the same name, and keeps nothing but a code of any other failure', async () => {
    for (const [detail, kept] of [
      ['account: local_twin 0x80131501', 'local_twin'],
      ['domain: other_domain 0x80131501', 'domain: other_domain 0x80131501'],
      ['allow: Le membre alice existe', 'script_failed'],
      // A Windows that is still starting: to ask again.
      ['domain: TimeoutException 0x80131505', AGENT_SILENT],
      ['members: TimeoutException 0x80131505', AGENT_SILENT],
      ['channel: starting 0x80131501', AGENT_SILENT],
      // Its domain does not answer it, or no longer knows it: the status goes to the log.
      ['channel: win32_1311 0x80131501', 'channel: win32_1311 0x80131501'],
      ['channel: win32_1789 0x80131501', 'channel: win32_1789 0x80131501'],
      ['channel: TimeoutException 0x80131505', 'channel: TimeoutException 0x80131505'],
    ]) {
      prints({ ok: false, detail })
      expect(await allowDomainUser(target, ALLOW, signal)).toEqual({ ok: false, detail: kept })
    }
  })

  it('runs nothing for what is no account of a domain: a group or a built-in identity would let others in', async () => {
    for (const odd of [
      { sid: '' }, { sid: 'S-1-5-11' }, { sid: 'S-1-5-32-545' }, { sid: SID }, { sid: `${SID}-1104 -x` }, { accountName: '' }, { domain: 'corp.test /x' },
      { previousSid: 'S-1-5-11' }, { previousSid: '' }, { previousSid: ALLOW.sid },
    ]) {
      expect(await allowDomainUser(target, { ...ALLOW, ...odd }, signal), JSON.stringify(odd)).toEqual({ ok: false, detail: 'invalid_input' })
    }
    expect(m.exec).not.toHaveBeenCalled()
  })

  it('tells a domain the desktop cannot reach from every other failure', () => {
    for (const detail of ['channel: win32_1311 0x80131501', 'channel: TimeoutException 0x80131505', 'channel: unreadable 0x80131501']) expect(CHANNEL_DOWN.test(detail), detail).toBe(true)
    for (const detail of [AGENT_SILENT, 'domain: other_domain 0x80131501', 'local_twin', 'script_failed']) expect(CHANNEL_DOWN.test(detail), detail).toBe(false)
  })

  // Seen in the lab: without its domain, Windows looks for the user among its own accounts and says that a good password is wrong.
  it('asks Windows for its secure channel, by the words of nltest since it exits with 0 whatever they say', () => {
    expect(at("$verify = '/sc_verify:' + $in['domain']")).toBeLessThan(at('try { Nltest 10 $verify }'))
    expect(at('try { Nltest 10 $verify }')).toBeLessThan(at("if ($said -notmatch '= 0 0x0') { throw 'unreadable' }"))
    expect(script).toContain("if ($said -match '= ([1-9]\\d{0,9}) 0x') { throw ('win32_' + $Matches[1]) }")
    expect(script).toContain('$nltest.WaitForExit($seconds * 1000)')
  })

  // Seen in the lab: one of two controllers gone, Windows takes up to 24 s to find the other, then answers in 0.05 s.
  it('asks once more when Windows did not answer in time, and only then: it may be on its way to another controller', () => {
    expect(script).toMatch(/try \{ Nltest 10 \$verify \}\s+catch \[TimeoutException\] \{ Nltest 15 \$verify \}/)
    const waits = [...script.matchAll(/\bNltest (\d+) \$verify/g)].map(w => Number(w[1]))
    expect(waits.reduce((a, b) => a + b)).toBeGreaterThan(24)
    // What is left of a connection for all the rest: the directory, the address, the start of PowerShell, the group.
    expect(ROUTE_DEADLINE_MS / 1000 - waits.reduce((a, b) => a + b)).toBeGreaterThanOrEqual(10)
  })

  it('takes a Windows that started less than 3 minutes ago for one that is still starting, by its own clock: the VM may have been on for days', () => {
    expect(at("throw 'unreadable'")).toBeLessThan(at("if (([Environment]::TickCount -band [int]::MaxValue) -lt 180000) { throw 'starting' }"))
  })

  it('refuses another domain, a local twin, then a domain out of reach, before it changes anything; the previous account leaves before the new one comes', () => {
    // The name of the step is what CHANNEL_DOWN reads: under another, the answer would be any failure of the account.
    const order = ["throw 'other_domain'", "throw 'local_twin'", "$step = 'channel'", '/sc_verify:', "$step = 'members'", 'Remove-LocalGroupMember', 'Add-LocalGroupMember'].map(at)
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('reads the raw members of the group: Get-LocalGroupMember stops at a SID without a name', () => {
    expect(script).not.toContain('Get-LocalGroupMember')
    expect(script).toContain("InvokeMember('objectSid'")
  })

  it('says apart an account that was there and could not be read: it may be of an administrator', () => {
    expect(script).toMatch(/Add-LocalGroupMember -SID \$group -Member \$in\['sid'\]; \$member = 'added' \}\s+catch \{ if \(\$_\.FullyQualifiedErrorId -notlike 'MemberExists\*'\) \{ throw \}; \$member = 'hidden' \}/)
  })

  it('adds an account only once ProxCenter has claimed it, and removes only the one it is told', () => {
    expect(script).toMatch(/if \(\$member -eq 'absent' -and \$in\['claimed'\]\) \{\n.*Add-LocalGroupMember -SID \$group -Member \$in\['sid'\]/)
    expect(script).toMatch(/if \(\$in\['previousSid'\]\) \{\n.*Remove-LocalGroupMember -SID \$group -Member \$in\['previousSid'\]/)
    expect(script.match(/(Add|Remove)-LocalGroupMember/g)).toHaveLength(2)
  })
})

/** The records of a registry.pol, read by the grammar of [MS-GPREG]. */
function readRecords(pol: Buffer) {
  const records: unknown[] = []
  let at = 0
  const take = (text: string) => { expect(pol.toString('utf16le', at, at + 2 * text.length)).toBe(text); at += 2 * text.length }
  const word = () => { const end = pol.indexOf('\0', at, 'utf16le'); const text = pol.toString('utf16le', at, end); at = end + 2; return text }
  const number = () => { at += 4; return pol.readUInt32LE(at - 4) }
  while (at < pol.length) {
    take('[')
    const key = word(); take(';')
    const name = word(); take(';')
    const type = number(); take(';')
    const size = number(); take(';')
    const data = pol.subarray(at, at + size); at += size
    take(']')
    records.push([key, name, type, type === 4 ? data.readUInt32LE() : data.toString('utf16le')])
  }
  return records
}

describe('a Windows whose user does not know its password never locks', () => {
  const account = scripts.ENSURE_ACCOUNT_SCRIPT
  const attempts = (s: string) => [
    ...[...s.matchAll(/^Attempt '(\w+)' \{\n((?:(?!Attempt ').*\n)*?)\}$/gm)].map(([, part, body]) => ({ part, body })),
    ...(s.includes("Attempt 'domain' {") ? [{ part: 'domain', body: s.slice(s.indexOf("Attempt 'domain' {")).split("\nAttempt '")[0] }] : []),
  ]
  const part = (s: string, name: string) => attempts(s).find(a => a.part === name)!.body

  it('by a local policy of that account alone: no lock entry, no password on the screen saver', () => {
    const body = part(account, 'policy')
    expect(body).toContain("'\\System32\\GroupPolicyUsers\\' + $user.SID.Value")
    const header = /FromBase64String\('([^']+)'\)/.exec(body)![1]
    expect(Buffer.from(header, 'base64')).toEqual(Buffer.from('PReg\x01\0\0\0', 'latin1'))
    const records = /foreach \(\$r in ('.+')\) \{/.exec(body)![1].split(', ').map(r => Buffer.from(r.slice(1, -1), 'base64'))
    expect(records.flatMap(readRecords)).toEqual([
      ['Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System', 'DisableLockWorkstation', 4, 1],
      ['Software\\Policies\\Microsoft\\Windows\\Control Panel\\Desktop', 'ScreenSaverIsSecure', 1, '0\0'],
    ])
    // The user half of the version is the high one; the registry extension reads the file.
    expect(body).toContain('$version + 0x10000')
    expect(body).toContain('[{35378EAC-683F-11D2-A89A-00C04FBBCFA2}{D02B1F73-3407-48AE-BA88-E8213C6761F1}]')
  })

  // What these lines do was run on Windows PowerShell: no such shell here.
  it('the policy script writes beside its two files, puts them in place in one move, and stops at a file it cannot read', () => {
    const body = part(account, 'policy')
    expect(body).not.toMatch(/WriteAll(Bytes|Lines|Text)/)
    expect(body.match(/\[IO\.File\]::Create\(/g)).toHaveLength(1)
    expect(body).toContain("[IO.File]::Replace($next, $path, $path + '.proxcenter-old')")
    expect(body.indexOf('Recover $file')).toBeLessThan(body.indexOf('ReadAllBytes($file)'))
    expect(body.indexOf('Recover $index')).toBeLessThan(body.indexOf('ReadAllLines($index, $bytes)'))
    expect(body.indexOf("$left.Add('policy_damaged'); return")).toBeLessThan(body.indexOf('Put $index'))
    expect(body.indexOf('Put $index')).toBeLessThan(body.indexOf('Put $file'))
  })

  it('and at once in a session that is open, which reads its policies at sign-in only', () => {
    const body = part(account, 'session')
    expect(body).toContain('[Microsoft.Win32.Registry]::Users.OpenSubKey($user.SID.Value)')
    expect(body).toContain("\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System', 'DisableLockWorkstation', 1, 'DWord')")
    expect(body).toContain("\\Software\\Policies\\Microsoft\\Windows\\Control Panel\\Desktop', 'ScreenSaverIsSecure', '0', 'String')")
  })

  it('whatever fails there, the account is answered, and nothing of the account is done there', () => {
    expect(attempts(account).map(a => a.part)).toEqual(['policy', 'session', 'inactivity', 'domain'])
    expect(account.indexOf("Attempt 'policy'")).toBeGreaterThan(account.indexOf('$answer.warning ='))
    expect(account).toMatch(/function Attempt\(\$part, \$do\) \{\n {2}try \{ & \$do \} catch \{/)
    for (const { body } of attempts(account)) expect(body).not.toMatch(/\$secret|\$in\[|Set-LocalUser|\bexit\b/)
  })

  it('a machine in a domain is asked once, and nothing of this is done there', () => {
    for (const s of [account, scripts.CONFIGURE_RDP_SCRIPT]) {
      expect(s.match(/PartOfDomain/g)).toHaveLength(1)
      const asked = s.indexOf("{ $null = $left.Add('lock_kept_in_domain'); return }")
      expect(asked).toBeGreaterThan(s.indexOf("Attempt 'domain' {"))
      for (const { part } of attempts(s).filter(a => a.part !== 'domain')) expect(s.indexOf(`Attempt '${part}' {`), part).toBeGreaterThan(asked)
    }
  })

  it('a WMI that does not answer holds neither the connection nor the lock of the script', () => {
    for (const s of [account, scripts.CONFIGURE_RDP_SCRIPT]) {
      const wait = Number(/if \(-not \$asked\.AsyncWaitHandle\.WaitOne\((\d+)\)\) \{ throw \(New-Object TimeoutException\) \}/.exec(s)?.[1])
      const cmdlet = 1000 * Number(/Get-CimInstance Win32_ComputerSystem -OperationTimeoutSec (\d+) /.exec(s)?.[1])
      // The cmdlet ends by itself when it can; the wait outside it ends whatever it does.
      expect(cmdlet).toBeGreaterThan(0)
      expect(wait).toBeGreaterThan(cmdlet)
      expect(wait).toBeLessThanOrEqual(ROUTE_DEADLINE_MS / 4)
      expect(s.indexOf('WaitOne(')).toBeLessThan(s.indexOf('EndInvoke('))
      // `exit` waits for a question that is still being asked.
      expect(s.endsWith("if ($wmi.InvocationStateInfo.State -eq 'Running') { [Environment]::Exit(0) }\nexit 0")).toBe(true)
    }
  })

  it('the inactivity limit that goes is said until Windows restarts, by a key that a restart removes', () => {
    for (const s of [account, scripts.CONFIGURE_RDP_SCRIPT]) {
      const body = part(s, 'inactivity')
      expect(body).toContain('[Microsoft.Win32.RegistryOptions]::Volatile')
      // Noted first: a limit that is gone is always one we can tell.
      expect(body.indexOf('CreateSubKey(')).toBeLessThan(body.indexOf('InactivityTimeoutSecs 0 -Type DWord'))
      expect(body).toContain("'inactivity_was_' + ")
    }
    const s = scripts.CONFIGURE_RDP_SCRIPT
    expect(s).toContain("if ($in['managedAccount']) {")
    expect(s.indexOf("if ($in['managedAccount']) {")).toBeLessThan(s.indexOf("$step = 'restart'"))
    // The restart that follows is the one it waits for.
    expect(s).toContain("$left.Remove('inactivity_restart')")
    expect(attempts(s).map(a => a.part)).toEqual(['inactivity', 'domain'])
  })
})

describe('readIdentity', () => {
  it('is what the desktop shows', async () => {
    prints(IDENTITY)
    expect(await readIdentity(target, signal)).toEqual({ status: 'ok', computerName: 'VDI-1', machineSid: SID, certFingerprint: FINGERPRINT, rdpListening: true })
  })

  it('says why nothing can be read', async () => {
    prints({ ok: false, detail: 'served_certificate: not_the_bound_one 0x80131501' })
    expect(await readIdentity(target, signal)).toEqual({ status: 'pending', detail: 'served_certificate: not_the_bound_one 0x80131501' })
  })

  it('is pending without a fingerprint of the contract, a machine SID, a name', async () => {
    for (const odd of [{ certFingerprint: '' }, { certFingerprint: FINGERPRINT.toUpperCase() }, { certFingerprint: FINGERPRINT.slice(7) }, { certFingerprint: `${FINGERPRINT}:0a` }, { machineSid: '' }, { machineSid: `${SID}-500` }, { computerName: '' }, { rdpListening: 'yes' }]) {
      prints({ ...IDENTITY, ...odd })
      expect(await readIdentity(target, signal), JSON.stringify(odd)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    }
  })
})

describe('ensureAccount', () => {
  it('says that it had to put the password back, or could not check it', async () => {
    for (const warning of ['password_reset', 'password_not_checked_1937']) {
      prints({ ok: true, name: 'alice', warning })
      expect(await ensureAccount(target, { ...ACCOUNT, resetPassword: false }, signal)).toEqual({ ok: true, name: 'alice', warning })
    }
    prints({ ok: true, name: 'alice', warning: 7 })
    expect(await ensureAccount(target, ACCOUNT, signal)).toEqual({ ok: true, name: 'alice' })
  })

  it('tries the password once, after the repair, and resets it only for a wrong one', () => {
    const s = scripts.ENSURE_ACCOUNT_SCRIPT
    expect(s.match(/::Try\(/g)).toHaveLength(1)
    expect(s.indexOf('Enable-LocalUser')).toBeLessThan(s.indexOf('::Try('))
    expect(s.indexOf("'IsAccountLocked'")).toBeLessThan(s.indexOf('::Try('))
    expect(s).toMatch(/-eq 1326\) \{\s+Set-LocalUser -SID \$user\.SID -Password \$secret/)
  })

  it('answers all the same when the password cannot be tried, and hides no failed reset', () => {
    const s = scripts.ENSURE_ACCOUNT_SCRIPT
    const guarded = /\n {2}try \{\n([\s\S]*?)\n {2}\} catch \{ \$code = \$_\.Exception\.GetBaseException\(\)\.HResult \}\n/.exec(s)?.[1]
    expect(guarded).toContain('Add-Type -TypeDefinition')
    expect(guarded).toContain('::Try(')
    expect(guarded).not.toContain('Set-LocalUser')
  })

  it('says what may still lock Windows, done all the same', async () => {
    prints({ ok: true, name: 'alice', lock: 'policy_0x80070005 inactivity_restart' })
    expect(await ensureAccount(target, ACCOUNT, signal)).toEqual({ ok: true, name: 'alice', lock: 'policy_0x80070005 inactivity_restart' })
    prints({ ok: true, name: 'alice', lock: 7 })
    expect(await ensureAccount(target, ACCOUNT, signal)).toEqual({ ok: true, name: 'alice' })
  })

  it('gives the name Windows knows', async () => {
    prints({ ok: true, name: 'alice-2' })
    expect(await ensureAccount(target, ACCOUNT, signal)).toEqual({ ok: true, name: 'alice-2' })
    prints({ ok: true, name: '' })
    expect(await ensureAccount(target, ACCOUNT, signal)).toEqual({ ok: false, detail: 'unreadable_answer' })
  })

  it('takes no other name than one it proposed or the one it knows, in its own spelling', async () => {
    const named = async (name: string, storedName: string | null = null) => {
      prints({ ok: true, name })
      return ensureAccount(target, { ...ACCOUNT, storedName }, signal)
    }
    expect(await named('ALICE-2')).toEqual({ ok: true, name: 'alice-2' })
    expect(await named('a.martin', 'a.martin')).toEqual({ ok: true, name: 'a.martin' })
    for (const name of ['Administrator', 'a.martin', 'alice ', 'alice\u0000', '.\\alice', 'x'.repeat(21)]) {
      expect(await named(name), name).toEqual({ ok: false, detail: 'unexpected_name: alice expected' })
    }
    // Our name, which tells what to rename it to; never the guest's.
    expect(await named('mallory', 'a.martin')).toEqual({ ok: false, detail: 'unexpected_name: a.martin expected' })
    // Longer than a Windows account name can be, whoever proposed it.
    expect((await named('x'.repeat(21), 'x'.repeat(21))).ok).toBe(false)
  })

  it('runs nothing without a marker, a name or a password: an empty marker is the description of any account', async () => {
    for (const odd of [{ marker: '' }, { marker: ' ' }, { names: [] }, { names: [''] }, { password: '' }]) {
      expect(await ensureAccount(target, { ...ACCOUNT, ...odd }, signal)).toEqual({ ok: false, detail: 'invalid_input' })
    }
    expect(m.exec).not.toHaveBeenCalled()
  })
})

describe('sysprep', () => {
  it('is started, never without an administrator password', async () => {
    prints({ ok: true })
    expect(await startSysprep(target, { adminPassword: PASSWORD }, signal)).toEqual({ ok: true })
    m.exec.mockClear()
    expect(await startSysprep(target, { adminPassword: '' }, signal)).toEqual({ ok: false, detail: 'invalid_input' })
    expect(m.exec).not.toHaveBeenCalled()
  })

  it('leaves Windows on, to be asked', () => {
    expect(scripts.START_SYSPREP_SCRIPT).toContain('/generalize /oobe /quit /quiet')
    expect(scripts.START_SYSPREP_SCRIPT).not.toContain('/shutdown')
  })

  it('is looked for before the state it leaves, and an earlier one is forgotten before anything else', () => {
    const at = (text: string) => { const i = scripts.START_SYSPREP_SCRIPT.indexOf(text); expect(i, text).toBeGreaterThan(-1); return i }
    expect(at('Get-Process -Name sysprep')).toBeLessThan(at(').ImageState'))
    expect(at('DeleteSubKey')).toBeLessThan(at("$step = 'locale'"))
  })

  // The printer of the portal needs its driver; nothing else does.
  it('has the PDF printer of Windows put back first, whatever comes of it', () => {
    const s = scripts.START_SYSPREP_SCRIPT, line = s.split('\n').find(l => l.includes('Enable-WindowsOptionalFeature'))!
    expect(line).toMatch(/^try \{ .*\.State -eq 'Disabled'.* -NoRestart \} \} catch \{ \}$/)
    expect(s.indexOf(line)).toBeLessThan(s.indexOf('sysprep.exe /generalize'))
  })

  it('is said sealed only once the registry, then the volume, are on the disk', () => {
    const s = scripts.SYSPREP_STATE_SCRIPT
    const at = (text: string) => { const i = s.indexOf(text); expect(i, text).toBeGreaterThan(-1); return i }
    expect(at('IMAGE_STATE_GENERALIZE_RESEAL_TO_OOBE')).toBeLessThan(at("$step = 'flush_registry'"))
    expect(at("$step = 'flush_registry'")).toBeLessThan(at('RegFlushKey'))
    expect(at('RegFlushKey')).toBeLessThan(at("$step = 'flush_volume'"))
    expect(at("$step = 'flush_volume'")).toBeLessThan(at('Write-VolumeCache'))
    expect(at('Write-VolumeCache')).toBeLessThan(at("$state = 'sealed'"))
  })

  it('is pending, with the reason, while what sysprep wrote cannot be flushed', async () => {
    prints({ ok: false, detail: 'flush_volume: AccessDenied 0x80070005' })
    expect(await sysprepState(target, signal)).toEqual({ status: 'pending', detail: 'flush_volume: AccessDenied 0x80070005' })
  })

  it('is sealed when Windows says so', async () => {
    prints({ ok: true, state: 'sealed', log: '' })
    expect(await sysprepState(target, signal)).toEqual({ status: 'sealed' })
  })

  it('is pending while it runs, and when the answer teaches nothing', async () => {
    prints({ ok: true, state: 'pending', log: '' })
    expect(await sysprepState(target, signal)).toEqual({ status: 'pending' })
    for (const odd of [{}, { state: true }, { state: 'SEALED' }, { state: 'failed' }]) {
      prints({ ok: true, ...odd })
      expect(await sysprepState(target, signal)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    }
    prints({ ok: false, detail: 'start: PathNotFound 0x80070002' })
    expect(await sysprepState(target, signal)).toEqual({ status: 'pending', detail: 'start: PathNotFound 0x80070002' })
    breaks('PVE 500 /x: {"message":"Agent error: guest-exec has been disabled\\n"}')
    expect(await sysprepState(target, signal)).toEqual({ status: 'pending', detail: 'agent_refused' })
  })

  it('tells its failure from its log, 2 KB of it', async () => {
    for (const [log, detail] of [[`x${'é'.repeat(2048)}`, 'é'.repeat(2048)], ['', 'Sysprep stopped without an error in its log']]) {
      prints({ ok: true, state: 'failed', log })
      expect(await sysprepState(target, signal)).toEqual({ status: 'failed', detail })
    }
  })
})

describe('prepareAppsServer', () => {
  const { PREPARE_APPS_SERVER_SCRIPT: script, INSTALL_ROLE_SCRIPT: installer } = scripts
  const at = (text: string) => { expect(script, text).toContain(text); return script.indexOf(text) }
  const inOrder = (...texts: string[]) => { const order = texts.map(at); expect(order, texts.join(' < ')).toEqual([...order].sort((a, b) => a - b)) }

  it('says how far the server is, and nothing else for an answer', async () => {
    for (const state of ['installing', 'restarting', 'ready'] as const) {
      prints({ ok: true, state })
      expect(await prepareAppsServer(target, LICENSE, signal)).toEqual({ ok: true, state })
    }
    for (const state of [undefined, true, 'READY', 'installed']) {
      prints({ ok: true, state })
      expect(await prepareAppsServer(target, LICENSE, signal), String(state)).toEqual({ ok: false, detail: 'unreadable_answer' })
    }
  })

  it('gives Windows the licence server, empty when there is none', async () => {
    prints({ ok: true, state: 'ready' })
    await prepareAppsServer(target, LICENSE, signal)
    await prepareAppsServer(target, { ...LICENSE, licenseServer: null }, signal)
    expect(m.exec.mock.calls.map(c => JSON.parse(c[2]))).toEqual([{ licenseServer: 'lic.corp.test', ...DELAYS }, { licenseServer: '', ...DELAYS }])
  })

  it('gives Windows the delay of the pool after the last application: 0 is at once, and never is no value at all', async () => {
    prints({ ok: true, state: 'ready' })
    for (const appsSignOutMinutes of [null, 0, 15]) await prepareAppsServer(target, { licenseServer: null, appsSignOutMinutes }, signal)
    expect(m.exec.mock.calls.map(c => JSON.parse(c[2]))).toEqual([
      { licenseServer: '', appsSignOutMs: '' },
      { licenseServer: '', appsSignOutMs: 0 },
      { licenseServer: '', appsSignOutMs: 900_000 },
    ])
    // A number becomes a REG_DWORD, and an empty text takes the value away.
    expect(script).toContain("if ($s[2] -isnot [string])")
  })

  it('runs nothing for what is no licence server', async () => {
    for (const licenseServer of ['', 'lic corp', 'lic.corp.test,evil', "lic'; exit"]) {
      expect(await prepareAppsServer(target, { ...LICENSE, licenseServer }, signal), licenseServer).toEqual({ ok: false, detail: 'invalid_input' })
    }
    expect(m.exec).not.toHaveBeenCalled()
  })

  it('keeps a step and a code of a failure, never a text of Windows', async () => {
    for (const [detail, kept] of [
      ['install: DISMAPI_Error__Failed_To_Enable_Updates 0x800f081f', 'install: DISMAPI_Error__Failed_To_Enable_Updates 0x800f081f'],
      ['install: no_result 0x80131501', 'install: no_result 0x80131501'],
      // The installation itself, which has ended: not a question to ask again.
      ['install: TimeoutException 0x80131505', 'install: TimeoutException 0x80131505'],
      ['role: not_in_service 0x80131501', 'role: not_in_service 0x80131501'],
      ['launch: exit_8 0x80131501', 'launch: exit_8 0x80131501'],
      ['install: La fonctionnalit\u00e9 est introuvable', 'script_failed'],
    ]) {
      prints({ ok: false, detail })
      expect(await prepareAppsServer(target, LICENSE, signal)).toEqual({ ok: false, detail: kept })
    }
  })

  // A failure stops the VM: never for a Windows that is only busy or starting.
  it.each([
    'installer: MethodInvocationException 0x80070020', 'service: TimeoutException 0x80131505', 'service: CimException 0x800706ba', 'service: unknown 0x80131501',
    'launch: TimeoutException 0x80131505', 'launch: starting 0x80131501', 'role: starting 0x80131501',
  ])('is to be asked again when Windows could not say: %s', async detail => {
    prints({ ok: false, detail })
    expect(await prepareAppsServer(target, LICENSE, signal)).toEqual({ ok: false, detail: AGENT_SILENT })
  })

  it('looks for an installation of its own first: Windows may say that the role is in service before the restart it needs', () => {
    inOrder("$step = 'installer'", 'OpenSubKey($roleRun)', "$step = 'restart'", "$step = 'service'", "state = 'ready'", "$step = 'launch'\n$id")
  })

  // The installation holds its file from its first moment to its last: no question to WMI, nor a process to recognise.
  it('takes a result file that is held for an installation at work', () => {
    expect(script).toMatch(/try \{ \$said = \[IO\.File\]::ReadAllText\(\$roleResult\) \}\n\s+catch \{\n\s+if \(\$_\.Exception\.GetBaseException\(\)\.HResult -ne 0x80070020\) \{ throw \}\n\s+Answer @\{ ok = \$true; state = 'installing' \}\n\s+exit 0/)
    expect(script).not.toContain('Get-CimInstance Win32_Process')
    inOrder('ReadAllText($roleResult)', "$step = 'restart'", "state = 'restarting'", "throw 'no_result'")
  })

  it('writes the volatile key before it starts the installation outside the agent, and that it did start after', () => {
    inOrder("$step = 'launch'\n$id", 'CreateSubKey($roleRun, $true, [Microsoft.Win32.RegistryOptions]::Volatile)', "$run.SetValue('Written', (Seconds), 'DWord')", "$run.SetValue('Id', $id)", '$code = Launch ', "$run.SetValue('Started', 1, 'DWord')")
    expect(script.match(/MethodName Create/g)).toHaveLength(1)
    expect(script).toContain(installer)
    expect(script).toContain(".Replace('RUN_ID', $id)")
  })

  it('forgets an installation that did not start, unless Windows did not answer in time: it may still start', () => {
    expect(script).toMatch(/if \(\$code -ne 0\) \{ throw \('exit_' \+ \$code\) \}\n\} catch \{\n\s+if \(\$_\.Exception\.GetBaseException\(\) -isnot \[TimeoutException\]\) \{ Forget; \$step = 'launch' \}\n\s+throw\n\}/)
  })

  it('gives one that has shown nothing yet 5 minutes, then calls it a failure only if Windows said that it started', () => {
    expect(script).toMatch(/if \(\$null -eq \$said -and \$age -lt 300\) \{\n\s+if \(\$started\) \{ Answer @\{ ok = \$true; state = 'installing' \}; exit 0 \}\n\s+\$step = 'launch'\n\s+throw 'starting'\n\s+\}\n\s+Forget\n/)
    expect(script).toContain("if ($started -or $null -ne $said) { throw 'no_result' }")
    // By a count that no change of the clock moves: a server has just joined its domain, and takes its time.
    expect(script).toContain('[Diagnostics.Stopwatch]::GetTimestamp()')
  })

  it('never lets two installations run: one works only while it holds the file, and is the one the key names', () => {
    const named = "if (-not (Named))"
    expect(installer.match(/if \(-not \(Named\)\)/g)).toHaveLength(2)
    expect(installer).toContain(String.raw`GetValue('HKEY_LOCAL_MACHINE\' + 'SOFTWARE\ProxCenter VDI Role', 'Id', '') -eq 'RUN_ID'`)
    const order = [installer.indexOf(named), installer.indexOf("'CreateNew', 'Write', 'None'"), installer.lastIndexOf(named), installer.indexOf('Install-WindowsFeature'), installer.lastIndexOf('$file.Dispose()')]
    expect(order[0]).toBeGreaterThan(-1)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    // Nothing is forgotten while one holds the file, and none can take it meanwhile.
    expect(script).toMatch(/function Forget \{\n\s+\$script:step = 'installer'\n\s+\$held = \[IO\.File\]::Open\(\$roleResult, 'Create', 'Write', 'None'\)\n\s+try \{ .*DeleteSubKey\(\$roleRun, \$false\) \} finally \{ \$held\.Dispose\(\) \}\n\s+\[IO\.File\]::Delete\(\$roleResult\)\n\}/)
  })

  it('tells a failure once and forgets it, so that a later try starts afresh', () => {
    expect(script).toMatch(/Forget\n\s+\$step = 'install'\n\s+if \(\$said -match .*\{ Answer @\{ ok = \$false; detail = 'install: ' \+ \$said \}; exit 0 \}/)
    // What an earlier try left is gone before the next one is said to run.
    expect(script).toMatch(/Forget\n\$step = 'launch'\n/)
  })

  it('restarts Windows for an installation that has just ended only: not in service after that is a failure, but not of a Windows still starting', () => {
    expect(script.match(/shutdown\.exe/g)).toHaveLength(1)
    expect(at('/r /t 5')).toBeLessThan(at("$step = 'service'"))
    expect(script).toMatch(/\$step = 'role'\nif \(.*-eq 'installed'\) \{\n\s+if \(StartedLately\) \{ throw 'starting' \}\n\s+Forget\n\s+\$step = 'role'\n\s+throw 'not_in_service'\n\}\nForget\n\$step = 'launch'/)
    expect(script).toContain('([Environment]::TickCount -band [int]::MaxValue) -lt 180000')
  })

  it('writes its settings each time it is ready', () => {
    inOrder("TerminalServerMode -eq 1) {", "$step = 'settings'", "SetValue('HKEY_LOCAL_MACHINE\\' + $s[0], $s[1], $s[2], 'DWord')", "state = 'ready'")
    const terminal = String.raw`SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services`
    for (const s of [script, scripts.READ_SERVER_SCRIPT]) {
      const list = [...s.matchAll(/^ {2}@\('([^']+)', '(\w+)', (.+?)\),?$/gm)].map(([, ...setting]) => setting)
      expect(list).toEqual([
        [terminal, 'fSingleSessionPerUser', '1'],
        [terminal, 'RemoteAppLogoffTimeLimit', "$in['appsSignOutMs']"],
        [terminal, 'MaxDisconnectionTime', '0'],
        [terminal, 'LicensingMode', '4'],
        [terminal, 'LicenseServers', "[string]$in['licenseServer']"],
        [String.raw`SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System`, 'ConsentPromptBehaviorUser', '0'],
      ])
      expect(s).not.toContain('PromptOnSecureDesktop')
    }
    expect(script).toContain('.DeleteValue($s[1], $false)')
  })

  // Seen in the lab: Windows only applies again a policy that changed. Until it is forced, what we wrote hides the value of the domain.
  it('has Windows put the policies of the domain back over its settings, without waiting for them nor failing for them', () => {
    const line = "try { $null = Launch ($windows + '\\System32\\cmd.exe /d /c gpupdate.exe /target:computer /force < nul') } catch {}"
    inOrder("$step = 'settings'", line, "state = 'ready'")
    expect(script.match(/gpupdate/g)).toHaveLength(1)
    // A question WMI did not answer would hold `exit`: only the end of the script gets past it.
    expect(script.slice(at(line), at("$step = 'role'"))).not.toContain('exit')
  })

  it('installs the role, and leaves one word or a code in a file of the administrators', () => {
    expect(installer).toContain('Install-WindowsFeature RDS-RD-Server')
    expect(installer).toContain("SetSecurityDescriptorSddlForm('O:BAG:SYD:P(A;;FA;;;SY)(A;;FA;;;BA)')")
    // It is a text between quotes of its own in the other script.
    expect(installer).not.toMatch(/^'@/m)
    expect(installer).not.toMatch(/Restart/)
  })

  it('ends within the time ProxCenter waits for it, and before the agent is cut', async () => {
    prints({ ok: true, state: 'ready' })
    await prepareAppsServer(target, LICENSE, signal)
    const waits = [...[...script.matchAll(/\bAsk (\d+) /g)].map(w => Number(w[1])), Number(/AddSeconds\((\d+)\)/.exec(script)![1])]
    expect(waits).toHaveLength(3)
    expect(waits.reduce((a, b) => a + b)).toBeLessThanOrEqual(m.exec.mock.calls[0][4] / 1000 - 15)
    expect(script.replace(installer, '')).not.toMatch(/WindowsFeature/)
  })
})

describe('readServer', () => {
  const { READ_SERVER_SCRIPT: script } = scripts

  it('says who is signed in, and what the server is', async () => {
    prints({ ok: true, ...SERVER, cutForMs: 9_000_000_000 })
    expect(await readServer(target, LICENSE, signal)).toEqual({ status: 'ok', info: SERVER, cutForMs: 9_000_000_000 })
    const other = { sessions: [], trialDays: null, roleInService: false, overridden: ['LicensingMode', 'LicenseServers'], welcomeMessage: true }
    prints({ ok: true, ...other, cutForMs: -1, noise: 'mallory' })
    expect(await readServer(target, { ...LICENSE, licenseServer: null }, signal)).toEqual({ status: 'ok', info: other, cutForMs: null })
    expect(m.exec.mock.calls.map(c => JSON.parse(c[2]))).toEqual([{ licenseServer: 'lic.corp.test', ...DELAYS }, { licenseServer: '', ...DELAYS }])
  })

  it('keeps nothing of a session but its four fields', async () => {
    prints({ ok: true, ...SERVER, cutForMs: -1, sessions: [{ ...ALICE, note: 'mallory' }] })
    expect(await readServer(target, LICENSE, signal)).toEqual({ status: 'ok', info: { ...SERVER, sessions: [ALICE] }, cutForMs: null })
  })

  it('takes 200 sessions, and not one more', async () => {
    const sessions = Array.from({ length: 201 }, (_, i) => ({ ...ALICE, id: i + 1 }))
    prints({ ok: true, ...SERVER, cutForMs: -1, sessions: sessions.slice(1) })
    expect(await readServer(target, LICENSE, signal)).toMatchObject({ status: 'ok', info: { sessions: { length: 200 } } })
    prints({ ok: true, ...SERVER, cutForMs: -1, sessions })
    expect(await readServer(target, LICENSE, signal)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
  })

  it('refuses the whole answer for one odd part of it: a person never disappears from the list', async () => {
    const one = (odd: object) => ({ sessions: [ALICE, { ...BOB, ...odd }] })
    for (const odd of [
      one({ sid: '' }), one({ sid: 'bob' }), one({ sid: `${BOB.sid} x` }), one({ sid: `${BOB.sid}\n` }), one({ id: 0 }), one({ id: -1 }), one({ id: 1.5 }), one({ id: '3' }),
      one({ account: 'bob' }), one({ account: '\\bob' }), one({ account: 'CORP\\' }), one({ account: 'CORP\\bob\u202e' }), one({ account: `CORP\\${'x'.repeat(65)}` }), one({ account: 7 }), one({ connected: 'yes' }),
      { sessions: [ALICE, null] }, { sessions: null }, { sessions: ALICE }, { sessions: undefined },
      { trialDays: -1 }, { trialDays: '119' }, { trialDays: 1.5 }, { trialDays: undefined }, { trialDays: 1e9 }, { roleInService: 1 }, { welcomeMessage: null },
      { overridden: ['PromptOnSecureDesktop'] }, { overridden: ['LicensingMode', 7] }, { overridden: 'LicensingMode' }, { overridden: undefined },
    ]) {
      prints({ ok: true, ...SERVER, cutForMs: -1, ...odd })
      expect(await readServer(target, LICENSE, signal), JSON.stringify(odd)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    }
  })

  it('names each setting once', async () => {
    prints({ ok: true, ...SERVER, cutForMs: -1, overridden: ['LicenseServers', 'LicensingMode', 'LicensingMode'] })
    expect(await readServer(target, LICENSE, signal)).toMatchObject({ info: { overridden: ['LicensingMode', 'LicenseServers'] } })
  })

  it('is pending, with a code, when Windows could not say', async () => {
    for (const [detail, kept] of [['sessions: COMException 0x800703f0', 'sessions: COMException 0x800703f0'], ['sessions: alice est absente', 'script_failed']]) {
      prints({ ok: false, detail })
      expect(await readServer(target, LICENSE, signal)).toEqual({ status: 'pending', detail: kept })
    }
    m.exec.mockClear()
    expect(await readServer(target, { ...LICENSE, licenseServer: 'lic corp' }, signal)).toEqual({ status: 'pending', detail: 'invalid_input' })
    expect(m.exec).not.toHaveBeenCalled()
  })

  it('says that there are too many rather than leave one out', async () => {
    expect(script).toMatch(/\$found = @\(\[PxcSessions\]::Read\(201\)\)\nif \(\$found\.Count -gt 200\) \{ throw 'too_many' \}/)
    prints({ ok: false, detail: 'sessions: too_many 0x80131501' })
    expect(await readServer(target, LICENSE, signal)).toEqual({ status: 'pending', detail: 'sessions: too_many 0x80131501' })
  })

  it('bounds its list, and waits neither for the lock nor for the list of features', () => {
    expect(script).toContain('found.Count < most')
    expect(script).not.toContain('proxcenter-vdi.lock')
    expect(script).not.toMatch(/WindowsFeature/)
    expect(script).not.toMatch(/SetValue|DeleteValue|CreateSubKey|shutdown/)
  })

  // A fresh Windows Server holds one NUL there: every server would have a message.
  it('takes a text of NUL and blanks for no welcome message, in both keys, text and caption', () => {
    const part = script.slice(script.indexOf("$step = 'welcome_message'"))
    for (const name of ["'Windows\\CurrentVersion\\Policies\\System'", "'Windows NT\\CurrentVersion\\Winlogon'", "'legalnoticetext'", "'legalnoticecaption'"]) expect(part).toContain(name)
    const [, holds] = /if \(\[string\]\[Microsoft\.Win32\.Registry\]::GetValue\(.*\) -match '([^']+)'\) \{ \$welcome = \$true \}/.exec(part) ?? []
    expect(holds).toBeTruthy()
    // Written the same in .NET and here.
    const isMessage = (text: string) => new RegExp(holds).test(text)
    for (const text of ['', '\0', '\0\0', ' ', '\r\n\t', ' \0\r\n\u00a0']) expect([text, isMessage(text)]).toEqual([text, false])
    for (const text of ['Legal notice', '\0 a', '.', '警告', '0', 'x00']) expect([text, isMessage(text)]).toEqual([text, true])
  })

  it('leaves out a session whose SID cannot be read only once it has no user', () => {
    expect(script).toMatch(/if \(!WTSQueryUserToken\(id, out token\)\) \{\n\s+int code = Marshal\.GetLastWin32Error\(\);\n\s+if \(String\.IsNullOrEmpty\(Text\(id, UserName\)\)\) return null;\n\s+throw Error\(code\);/)
  })
})

describe('serverOccupied', () => {
  const { SERVER_OCCUPIED_SCRIPT: script } = scripts

  it('says whether somebody is there, and takes nothing else for an answer', async () => {
    for (const occupied of [true, false]) {
      prints({ ok: true, occupied })
      expect(await serverOccupied(target, signal)).toEqual({ status: 'ok', occupied })
    }
    expect(m.exec.mock.calls[0][2]).toBeUndefined()
    for (const occupied of [undefined, null, 0, 'false', []]) {
      prints({ ok: true, occupied })
      expect(await serverOccupied(target, signal)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    }
  })

  it('is pending, with a code, when Windows could not say', async () => {
    for (const [detail, kept] of [['sessions: COMException 0x800706ba', 'sessions: COMException 0x800706ba'], ['sessions: alice', 'script_failed']]) {
      prints({ ok: false, detail })
      expect(await serverOccupied(target, signal)).toEqual({ status: 'pending', detail: kept })
    }
  })

  // Whatever else it asked could fail, and lose the word of the sessions with it.
  it('asks nothing but the sessions: no SID, no WMI, no setting, no limit, no lock, no input', () => {
    expect(ownPart(script)).not.toMatch(/WTSQueryUserToken|WindowsIdentity\(|\bAsk\b|Cim|\$settings|Registry\]|too_many|most|proxcenter-vdi\.lock|\$in\b|ReadToEnd/)
  })

  it('stops at the first session with a user, but the one of Windows itself, and goes on after an error on one', () => {
    expect(script).toMatch(/for \(int i = 0; i < count; i\+\+\) \{\n.*\n\s+try \{ if \(s\.Id != 0 && !String\.IsNullOrEmpty\(Text\(s\.Id, UserName\)\)\) return true; \}\n\s+catch \(Exception e\) \{ if \(error == null\) error = e; \}\n\s+\}/)
  })

  it('fails when nobody was found and a session could not be read, with the first error; one that is gone is no error', () => {
    const body = script.slice(script.indexOf('public static bool Occupied()'))
    expect(body).toMatch(/^.*\n\s+Exception error = null;\n/)
    // After the last session only, and before the word that nobody is there.
    expect(body).toMatch(/\} finally \{ WTSFreeMemory\(list\); \}\n\s+if \(error != null\) throw error;\n\s+return false;\n\s+\}/)
    expect(body.match(/return false/g)).toHaveLength(1)
    expect(script).toMatch(/if \(code == 2 \|\| code == 7022\) return null;\n\s+throw Error\(code\);/)
    expect(script).toMatch(/if \(!WTSEnumerateSessionsW\(.*\)\) throw Error/)
    expect(script).toContain('Answer @{ ok = $true; occupied = [PxcSessions]::Occupied() }')
  })
})

describe('warnServerSessions', () => {
  const { WARN_SERVER_SESSIONS_SCRIPT: script } = scripts

  it('gives the people and the message, as they are, on the standard input alone', async () => {
    prints({ ok: true })
    const text = 'Enregistrez votre travail : "5 minutes" $x `'
    expect(await warnServerSessions(target, { ...WARNING, sessions: [{ ...WARNING.sessions[0], account: 'x' } as any], text }, signal)).toEqual({ ok: true })
    expect(JSON.parse(m.exec.mock.calls[0][2])).toEqual({ sessions: WARNING.sessions, title: WARNING.title, text })
  })

  it('runs nothing for session 0, nor for what is no session or no SID', async () => {
    for (const odd of [{ id: 0 }, { id: 1.5 }, { sid: '' }, { sid: 'alice' }]) {
      expect(await warnServerSessions(target, { ...WARNING, sessions: [WARNING.sessions[0], { ...WARNING.sessions[0], ...odd }] }, signal)).toEqual({ ok: false, detail: 'invalid_input' })
    }
    expect(m.exec).not.toHaveBeenCalled()
  })

  it('compares the SID of each session before it shows anything there, and does not wait for an answer', () => {
    expect(script).toMatch(/if \(Sid\(id\) != sid\) return;/)
    expect(script).toContain('0, out answer, false))')
  })
})

describe('signOutCutSessions', () => {
  const { SIGN_OUT_CUT_SESSIONS_SCRIPT: script } = scripts

  it('gives the script how long and whom to leave, and says whose sessions it closed', async () => {
    for (const closed of [[], [ALICE.sid, BOB.sid]]) {
      prints({ ok: true, closed })
      expect(await signOutCutSessions(target, { afterMs: 30_000, except: [ALICE.sid] }, signal)).toEqual({ ok: true, closed })
    }
    expect(JSON.parse(m.exec.mock.calls[0][2])).toEqual({ afterMs: 30_000, except: [ALICE.sid] })
    for (const closed of [undefined, 1, ['mallory'], [7]]) {
      prints({ ok: true, closed })
      expect(await signOutCutSessions(target, { afterMs: 30_000, except: [] }, signal)).toEqual({ ok: false, detail: 'unreadable_answer' })
    }
  })

  it('runs nothing for a delay that would close every session, nor for what is no SID', async () => {
    for (const odd of [{ afterMs: 0 }, { afterMs: -1 }, { afterMs: 1.5 }, { afterMs: NaN }, { except: ['alice'] }]) {
      expect(await signOutCutSessions(target, { afterMs: 30_000, except: [], ...odd }, signal), JSON.stringify(odd)).toEqual({ ok: false, detail: 'invalid_input' })
    }
    expect(m.exec).not.toHaveBeenCalled()
  })

  it('asks Windows again for each one, right before it closes it, and leaves one that is on screen', () => {
    const cut = script.indexOf('long cut = CutFor(s.Id);'), leaves = script.indexOf('if (cut < 0 || cut < after) continue;'), closes = script.indexOf('if (WTSLogoffSession(')
    expect(cut).toBeGreaterThan(script.indexOf('except.Contains(sid)'))
    expect(leaves).toBeGreaterThan(cut)
    expect(closes).toBeGreaterThan(leaves)
    expect(script).toContain('t.State != Disconnected || t.Cut == 0 ? -1')
  })
})

describe('closeServerSession', () => {
  const { CLOSE_SERVER_SESSION_SCRIPT: script } = scripts
  const one = { id: 2, sid: ALICE.sid }

  it('says whether that session was closed', async () => {
    for (const closed of [true, false]) {
      prints({ ok: true, closed })
      expect(await closeServerSession(target, one, signal)).toEqual({ ok: true, closed })
    }
    expect(JSON.parse(m.exec.mock.calls[0][2])).toEqual(one)
    for (const closed of [undefined, 1, 'true']) {
      prints({ ok: true, closed })
      expect(await closeServerSession(target, one, signal)).toEqual({ ok: false, detail: 'unreadable_answer' })
    }
  })

  it('keeps a code of a failure', async () => {
    for (const [detail, kept] of [['session: COMException 0x80070005', 'session: COMException 0x80070005'], ['session: alice', 'script_failed']]) {
      prints({ ok: false, detail })
      expect(await closeServerSession(target, one, signal)).toEqual({ ok: false, detail: kept })
    }
  })

  it('runs nothing for session 0, which is Windows itself, nor for what is no session or no SID', async () => {
    for (const odd of [{ id: 0 }, { id: -1 }, { id: 1.5 }, { id: Number.NaN }, { id: 2 ** 31 }, { sid: '' }, { sid: 'alice' }, { sid: `${ALICE.sid}\n` }]) {
      expect(await closeServerSession(target, { ...one, ...odd }, signal), JSON.stringify(odd)).toEqual({ ok: false, detail: 'invalid_input' })
    }
    expect(m.exec).not.toHaveBeenCalled()
  })

  it('compares the SID of the session, then signs out that session alone, in the same call', () => {
    expect(script).toMatch(/if \(Sid\(id\) != sid\) return false;\n\s+if \(!WTSLogoffSession\(IntPtr\.Zero, id, false\)\)/)
    expect(script).toContain("[PxcSessions]::Close([int]$in['id'], [string]$in['sid'])")
    expect(script).not.toContain('WTSEnumerateSessions')
  })

  it('is the only script that signs anybody out of a server, and nothing here comes from logoff.ts, which signs everybody out', () => {
    const texts = Object.entries(scripts).filter((e): e is [string, string] => e[0].endsWith('_SCRIPT'))
    expect(texts.length).toBeGreaterThan(12)
    expect(texts.filter(([, s]) => /WTSLogoffSession|WTSDisconnectSession|logoff\.exe|rwinsta/i.test(s)).map(([k]) => k).sort()).toEqual(['CLOSE_SERVER_SESSION_SCRIPT', 'SIGN_OUT_CUT_SCRIPT', 'SIGN_OUT_CUT_SESSIONS_SCRIPT'])
    // The other one is for the desktops of one user (guestSession.ts).
    expect(readFileSync(new URL('windowsGuest.ts', import.meta.url), 'utf8')).not.toMatch(/SIGN_OUT_CUT(?!_SESSIONS)/)
    for (const file of ['windowsGuest.ts', 'windowsScripts.ts']) {
      expect(readFileSync(new URL(file, import.meta.url), 'utf8'), file).not.toMatch(/(?:from|import\(|import)\s*['"][^'"]*\/logoff['"]/)
    }
  })
})

describe('what an application may be', () => {
  it('is a local program: no share, no device, no way up, nothing left to expand, nothing Windows forbids or rewrites', () => {
    for (const path of [ERP.path, NOTES.path, 'c:\\APPS\\Été 100%\\소영 & co\\RUN.EXE', "C:\\it's\\a.b\\..x\\a.exe", `C:\\${'x'.repeat(253)}.exe`]) expect(isProgramPath(path), path).toBe(true)
    for (const path of [
      '', 'notes.exe', '\\\\srv\\share\\a.exe', '\\\\?\\C:\\a.exe', '\\\\.\\C:\\a.exe', '\\a.exe', 'C:a.exe', 'C:/a.exe', 'C:\\a/b.exe', 'C:\\a.cmd', 'C:\\a.exe.lnk', 'C:\\a.exe\\', 'C:\\a.exe ', ' C:\\a.exe', '"C:\\a.exe"',
      'C:\\a\\..\\b.exe', 'C:\\..\\b.exe', 'C:\\.\\b.exe', 'C:\\a\\.. \\b.exe', 'C:\\a.\\b.exe', 'C:\\\\b.exe', 'C:\\.exe', '%ProgramFiles%\\a.exe', 'C:\\%APP%\\a.exe', 'C:\\%ProgramFiles(x86)%\\a.exe',
      'C:\\a.exe:b.exe', 'C:\\a*.exe', 'C:\\a?.exe', 'C:\\a|b.exe', 'C:\\<a>.exe', 'C:\\a\n.exe', 'C:\\a.exe\n', 'C:\\a\u202e.exe', 'C:\\a\u2028b.exe', 'C:\\a\u2029\\b.exe', 'C:\\a\0.exe', `C:\\${'x'.repeat(254)}.exe`,
    ]) expect(isProgramPath(path), JSON.stringify(path)).toBe(false)
  })

  it('has a name that shows, bounded arguments, and an alias of ours', () => {
    for (const name of ['a', 'Paint 3D', '그림판', 'x'.repeat(64)]) expect(isAppName(name), name).toBe(true)
    for (const name of ['', '  ', ' a', 'a ', `a${' '.repeat(1_000_000)}`, 'x'.repeat(65), 'a\tb', 'a\n', 'a\u202eb', 'a\ud800', 'a\u2028b', 'a\u2029b']) expect(isAppName(name), JSON.stringify(name).slice(0, 80)).toBe(false)
    for (const args of ['', '/a "b c" %1', 'x'.repeat(1024)]) expect(isProgramArgs(args)).toBe(true)
    for (const args of ['x'.repeat(1025), 'a\r\nb', 'a\0', 'a\u2028b', 'a\u2029']) expect(isProgramArgs(args)).toBe(false)
    expect(isAppAlias(ERP.alias)).toBe(true)
    for (const alias of ['', 'pxc-', 'notepad', 'PXC-0a1b2c3d4e5f', 'pxc-0a1b2c3d4e5', 'pxc-0a1b2c3d4e5f6', 'pxc-0a1b2c3d4e5g', 'pxc-0a1b2c3d4e5f\n', 'pxc-..\\..\\a']) expect(isAppAlias(alias), alias).toBe(false)
  })
})

describe('readStartMenu', () => {
  const { READ_START_MENU_SCRIPT: script } = scripts
  const unreadable = { status: 'pending', detail: 'unreadable_answer' }

  it('says the programs, with nothing but their five fields', async () => {
    const edge = { name: 'Edge', path: 'C:\\Edge\\msedge.exe', args: '--profile=1', identity: null, icon: null }
    prints({ ok: true, programs: [{ ...PAINT, note: 'mallory' }, edge] })
    expect(await readStartMenu(target, signal)).toEqual({ status: 'ok', programs: [PAINT, edge] })
    expect(m.exec.mock.calls[0][2]).toBeUndefined()
    prints({ ok: true, programs: [] })
    expect(await readStartMenu(target, signal)).toEqual({ status: 'ok', programs: [] })
  })

  it('takes 200 programs, and not one more', async () => {
    const programs = Array.from({ length: 201 }, (_, i) => ({ ...PAINT, name: `P${i}`, icon: null }))
    prints({ ok: true, programs: programs.slice(1) })
    expect(await readStartMenu(target, signal)).toMatchObject({ status: 'ok', programs: { length: 200 } })
    prints({ ok: true, programs })
    expect(await readStartMenu(target, signal)).toEqual(unreadable)
  })

  it('takes an icon of 64 KiB, and 1 MiB of them in all', async () => {
    const menu = (...sizes: number[]) => prints({ ok: true, programs: sizes.map(size => ({ ...PAINT, icon: png(size) })) })
    menu(64 * 1024)
    expect(await readStartMenu(target, signal)).toMatchObject({ status: 'ok' })
    menu(64 * 1024 + 1)
    expect(await readStartMenu(target, signal)).toEqual(unreadable)
    menu(...Array(11).fill(64 * 1024))
    expect(await readStartMenu(target, signal)).toMatchObject({ status: 'ok' })
    menu(...Array(12).fill(64 * 1024))
    expect(await readStartMenu(target, signal)).toEqual(unreadable)
  })

  it('refuses the whole answer for one odd program', async () => {
    for (const odd of [
      { path: 'C:\\a.msc' }, { path: '\\\\srv\\a.exe' }, { path: 'C:\\a\\..\\b.exe' }, { path: '%windir%\\a.exe' }, { path: `C:\\${'x'.repeat(260)}.exe` }, { path: null },
      { name: 'Pa\u0007int' }, { name: '' }, { name: 'Paint ' }, { name: `a${' '.repeat(1_000_000)}` }, { name: 'x'.repeat(65) }, { name: 7 }, { args: 'a\nb' }, { args: 'x'.repeat(1025) }, { args: undefined }, { args: ['a'] },
      { identity: '' }, { identity: 'x'.repeat(129) }, { identity: 'a\0' }, { identity: undefined }, { icon: '' }, { icon: undefined }, { icon: 'not base64' }, { icon: `${png(9)}\n` }, { icon: Buffer.from('<svg/>').toString('base64') },
    ]) {
      prints({ ok: true, programs: [PAINT, { ...PAINT, ...odd }] })
      expect(await readStartMenu(target, signal), JSON.stringify(odd).slice(0, 200)).toEqual(unreadable)
    }
    for (const programs of [undefined, null, PAINT, [null], ['a']]) {
      prints({ ok: true, programs })
      expect(await readStartMenu(target, signal), JSON.stringify(programs)).toEqual(unreadable)
    }
  })

  it('is pending, with a code, when Windows could not say', async () => {
    for (const [detail, kept] of [['menu: COMException 0x80040154', 'menu: COMException 0x80040154'], ['menu: C:\\ERP\\erp.exe', 'script_failed']]) {
      prints({ ok: false, detail })
      expect(await readStartMenu(target, signal)).toEqual({ status: 'pending', detail: kept })
    }
  })

  it('leaves out by itself what would be refused here, so that one odd shortcut never hides the others', () => {
    expect(script).toContain(PROGRAM_PATH)
    expect(script).toMatch(/\$path\.Length -gt 260 .*\$arguments\.Length -gt 1024 .*-match '\[\\p\{C\}\\p\{Zl\}\\p\{Zp\}\]'/)
    expect(script).toContain("-replace '[\\p{C}\\p{Zl}\\p{Zp}]').Trim()")
    expect(script).toContain("$identity -match '[\\p{C}\\p{Zl}\\p{Zp}]'")
    expect(script).toContain('$name.Length -gt 64')
    expect(script).toContain('$identity.Length -gt 128')
    expect(script).toContain('Select-Object -First 200')
    expect(script).toContain('png.Length > 65536')
    expect(script).toContain('$room = 1048576')
  })

  // Seen in the lab: the target is empty when the package gives no icon, else it is the file that holds it.
  it('asks Windows Installer for the program of a shortcut it advertises, by calls that install and repair nothing', () => {
    const order = ["if (-not $path -or $path.StartsWith($windows + '\\Installer\\', 'OrdinalIgnoreCase')) {", 'if (-not $msi) { continue }', '$path = [string][PxcInstaller]::Target($file)', '$path.Length -gt 260', PROGRAM_PATH, '[IO.File]::Exists($path)'].map(t => script.indexOf(t))
    expect(order).not.toContain(-1)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect([...new Set(script.match(/\bMsi\w+(?=\()/g))]).toEqual(['MsiGetShortcutTargetW', 'MsiGetComponentPathW'])
    // Installed, and local.
    expect(script).toMatch(/MsiGetComponentPathW\(.*\) == 3 \? path\.ToString\(\) : null/)
    expect(script).toMatch(/\$msi = \$false\ntry \{\nAdd-Type [^]*?\n'@\n\$msi = \$true\n\} catch \{\}\n/)
  })

  it('says why nothing was found when that is because of errors, and only then', () => {
    expect(script.match(/if \(-not \$failure\) \{ \$failure = \$_ \}/g)).toHaveLength(2)
    expect(script).toContain('if (-not $found.Count -and $failure) { throw $failure }')
  })

  it('only looks: no lock, nothing written, no icon fetched from a share, and nothing of the administration folder', () => {
    expect(ownPart(script)).not.toMatch(/proxcenter-vdi\.lock|SetValue|CreateSubKey|DeleteSubKey|\.Save\(\)|\$in\b/)
    expect(script).toContain("GetFolderPath('CommonAdminTools')")
    expect(script).toContain("$file -match '^[A-Za-z]:\\\\'")
  })
})

describe('readPrograms', () => {
  const { READ_PROGRAMS_SCRIPT: script } = scripts
  const unreadable = { status: 'pending', detail: 'unreadable_answer' }
  const ask = (...paths: string[]) => readPrograms(target, { paths }, signal)

  it('goes on without icons, as the Start menu does, when Windows cannot build what draws them', () => {
    for (const [text, uses] of [[script, ['if ($exists -and $icons) {']], [scripts.READ_START_MENU_SCRIPT, ["if ($icons -and $p.icon -match '", 'if ($icons -and -not $icon) {']]] as const) {
      expect(text).toMatch(/\$icons = \$false\ntry \{\nAdd-Type -ReferencedAssemblies System\.Drawing [^]*?\n'@\n\$icons = \$true\n\} catch \{\}\n/)
      // Each time an icon is drawn, only once that is known.
      for (const use of uses) expect(text).toContain(use)
      expect(text.match(/\[PxcIcons\]::Png\(/g)).toHaveLength(uses.length)
    }
  })

  it('says of each program, in the order asked, whether it is there, and its icon', async () => {
    const programs = [{ exists: false, icon: null }, { exists: true, icon: PAINT.icon }, { exists: true, icon: null }]
    prints({ ok: true, programs: programs.map(p => ({ ...p, noise: 'mallory' })), noise: 'mallory' })
    expect(await ask(NOTES.path, PAINT.path, ERP.path)).toEqual({ status: 'ok', programs })
    expect(m.exec).toHaveBeenCalledTimes(1)
    expect(JSON.parse(m.exec.mock.calls[0][2])).toEqual({ paths: [NOTES.path, PAINT.path, ERP.path] })
  })

  it('takes nothing else for an answer', async () => {
    const there = { exists: true, icon: PAINT.icon }
    for (const odd of [{ exists: undefined }, { exists: 'true' }, { icon: undefined }, { icon: 'a' }, { icon: png(64 * 1024 + 1) }, { exists: false }]) {
      prints({ ok: true, programs: [there, { ...there, ...odd }] })
      expect(await ask(ERP.path, NOTES.path), JSON.stringify(odd).slice(0, 200)).toEqual(unreadable)
    }
    for (const programs of [undefined, null, there, [], [there], [there, there, there], [there, null], [there, 'a']]) {
      prints({ ok: true, programs })
      expect(await ask(ERP.path, NOTES.path), JSON.stringify(programs)?.slice(0, 200)).toEqual(unreadable)
    }
    prints({ ok: false, detail: 'programs: C:\\ERP' })
    expect(await ask(ERP.path)).toEqual({ status: 'pending', detail: 'script_failed' })
  })

  it('takes 1 MiB of icons in all, which the script holds to as the Start menu does', async () => {
    const paths = (count: number) => Array.from({ length: count }, (_, i) => `C:\\apps\\${i}.exe`)
    const icons = (count: number) => prints({ ok: true, programs: paths(count).map(() => ({ exists: true, icon: png(64 * 1024) })) })
    icons(11)
    expect(await ask(...paths(11))).toMatchObject({ status: 'ok', programs: { length: 11 } })
    icons(12)
    expect(await ask(...paths(12))).toEqual(unreadable)
    const bound = 'if ($icon) { if ($icon.Length -gt $room) { $icon = $null } else { $room -= $icon.Length } }'
    for (const text of [script, scripts.READ_START_MENU_SCRIPT]) {
      expect(text).toContain('$room = 1048576')
      expect(text).toContain(bound)
    }
  })

  it('runs nothing for what is no local program, for none, nor for more than 50', async () => {
    for (const path of ['', '\\\\srv\\share\\a.exe', 'C:\\a.cmd', 'C:\\a\\..\\b.exe']) expect(await ask(ERP.path, path), path).toEqual({ status: 'pending', detail: 'invalid_input' })
    expect(await ask()).toEqual({ status: 'pending', detail: 'invalid_input' })
    expect(await ask(...Array(51).fill(ERP.path))).toEqual({ status: 'pending', detail: 'invalid_input' })
    expect(m.exec).not.toHaveBeenCalled()
  })

  // Proxmox refuses more than 65,536 characters, and one that is not ASCII takes six.
  it('runs nothing for paths that do not fit in one call; those of a list that can be published do', async () => {
    const paths = (letter: string, size: number) => Array.from({ length: 50 }, (_, i) => `C:\\${letter.repeat(size)}${String(i).padStart(2, '0')}.exe`)
    expect(await ask(...paths('그', 250))).toEqual({ status: 'pending', detail: 'too_long' })
    expect(m.exec).not.toHaveBeenCalled()
    let size = 250
    const list = () => paths('그', size).map((path, i) => ({ alias: `pxc-${String(i).padStart(12, '0')}`, name: 'a', path, args: null }))
    while (!publishable(list())) size--
    prints({ ok: true, programs: Array(50).fill({ exists: true, icon: null }) })
    expect(await ask(...paths('그', size))).toMatchObject({ status: 'ok' })
  })

  it('only looks: no lock, nothing written', () => {
    expect(script).not.toMatch(/proxcenter-vdi\.lock|SetValue|CreateSubKey|DeleteSubKey|\.Save\(\)/)
  })
})

describe('publishApps', () => {
  const { PUBLISH_APPS_SCRIPT: script } = scripts
  const at = (text: string) => { expect(script, text).toContain(text); return script.indexOf(text) }

  it('gives Windows the whole list, and says whose program is not there', async () => {
    for (const missing of [[], [NOTES.alias], [ERP.alias, NOTES.alias]]) {
      prints({ ok: true, missing })
      expect(await publishApps(target, { apps: [ERP, NOTES], revision: REVISION }, signal)).toEqual({ ok: true, missing })
    }
    expect(JSON.parse(m.exec.mock.calls[0][2])).toEqual({ apps: [ERP, { ...NOTES, args: '' }], revision: REVISION })
  })

  it('takes an empty list, which removes all of ours', async () => {
    prints({ ok: true, missing: [] })
    expect(await publishApps(target, { apps: [], revision: REVISION }, signal)).toEqual({ ok: true, missing: [] })
    expect(JSON.parse(m.exec.mock.calls[0][2])).toEqual({ apps: [], revision: REVISION })
  })

  it('refuses an alias it did not ask about, and any odd answer', async () => {
    for (const missing of [['pxc-000000000000'], [ERP.alias, NOTES.alias], [ERP.alias, ERP.alias], [null], ERP.alias, null, undefined]) {
      prints({ ok: true, missing })
      expect(await publishApps(target, { apps: [ERP], revision: REVISION }, signal), JSON.stringify(missing)).toEqual({ ok: false, detail: 'unreadable_answer' })
    }
  })

  it('runs nothing for what Windows must not be given', async () => {
    const many = Array.from({ length: 51 }, (_, i) => ({ ...ERP, alias: `pxc-${String(i).padStart(12, '0')}` }))
    for (const apps of [
      many, [ERP, { ...NOTES, alias: ERP.alias }], [{ ...ERP, alias: 'notepad' }], [{ ...ERP, name: 'a\nb' }], [{ ...ERP, name: ' ' }], [{ ...ERP, name: 'ERP ' }], [{ ...ERP, path: 'C:\\a.cmd' }], [{ ...ERP, args: 'x'.repeat(1025) }], [{ ...ERP, args: 'a\0' }],
    ]) expect(await publishApps(target, { apps, revision: REVISION }, signal), JSON.stringify(apps).slice(0, 200)).toEqual({ ok: false, detail: 'invalid_input' })
    expect(m.exec).not.toHaveBeenCalled()
    prints({ ok: true, missing: [] })
    expect(await publishApps(target, { apps: many.slice(1), revision: REVISION }, signal)).toEqual({ ok: true, missing: [] })
  })

  it('runs nothing for a number that Windows could not compare', async () => {
    for (const revision of [0, -1, 1.5, NaN, Infinity, 2 ** 53, '1' as any, undefined as any]) expect(await publishApps(target, { apps: [ERP], revision }, signal), String(revision)).toEqual({ ok: false, detail: 'invalid_input' })
    expect(m.exec).not.toHaveBeenCalled()
  })

  // Proxmox refuses more than 65,536 characters, and nothing would ever be published.
  it('runs nothing for a list that does not fit in one call, as publishable says of the very text that is sent', async () => {
    const list = (count: number, args: string) => Array.from({ length: count }, (_, i) => ({ ...ERP, alias: `pxc-${String(i).padStart(12, '0')}`, args }))
    prints({ ok: true, missing: [] })
    const fits = list(50, 'x'.repeat(1000))
    expect(publishable(fits)).toBe(true)
    expect(await publishApps(target, { apps: fits, revision: REVISION }, signal)).toEqual({ ok: true, missing: [] })
    expect(m.exec.mock.calls[0][2].length).toBeGreaterThan(50_000)
    m.exec.mockClear()
    // Sent as \\uXXXX, six characters each; a quote is two.
    for (const apps of [list(12, '그'.repeat(1000)), list(50, '"'.repeat(700))]) {
      expect(publishable(apps)).toBe(false)
      expect(await publishApps(target, { apps, revision: REVISION }, signal)).toEqual({ ok: false, detail: 'too_long' })
    }
    expect(m.exec).not.toHaveBeenCalled()
    // The first list that does not fit is still under the limit of Proxmox.
    let size = 1
    while (publishable(list(12, '그'.repeat(size)))) size++
    expect(size).toBeGreaterThan(700)
    expect(12 * 6 * size).toBeLessThan(65_536)
    expect(publishable([])).toBe(true)
  })

  it('keeps a code of a failure, never a path', async () => {
    for (const [detail, kept] of [['write: SecurityException 0x80131500', 'write: SecurityException 0x80131500'], ['write: C:\\ERP', 'script_failed']]) {
      prints({ ok: false, detail })
      expect(await publishApps(target, { apps: [ERP], revision: REVISION }, signal)).toEqual({ ok: false, detail: kept })
    }
  })

  // A script whose answer was lost may still wait for the lock, and get it after a newer one.
  it('gives way to a newer list, once it has the lock and before it writes anything', async () => {
    const order = [
      "'\\System32\\proxcenter-vdi.lock'", "$step = 'order'\n", "CreateSubKey('SOFTWARE\\ProxCenter VDI Apps')", "$kept = $seen.GetValue('Revision')",
      "if ($kept -is [long] -and $revision -lt $kept -and $kept - $revision -le 3600000) { throw 'newer_list' }", "$seen.SetValue('Revision', $revision, 'QWord')", "$step = 'write'\n", 'TSAppAllowList', "SetValue('fDisabledAllowList'",
    ].map(at)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    // Whatever .NET made of the number, and never kept volatile.
    expect(script).toContain("$revision = [long]$in['revision']")
    expect(script).not.toMatch(/volatile/i)
    // Nothing is written nor created in between.
    expect(script.slice(order[0], order[7]).match(/SetValue|CreateSubKey/g)).toEqual(['CreateSubKey', 'SetValue', 'CreateSubKey'])
    prints({ ok: false, detail: 'order: newer_list 0x80131501' })
    expect(await publishApps(target, { apps: [ERP], revision: REVISION }, signal)).toEqual({ ok: false, detail: 'order: newer_list 0x80131501' })
  })

  it('has the list applied, then writes what stays, then removes the rest', () => {
    const order = ["SetValue('fDisabledAllowList', 0, 'DWord')", "SetValue('Path', [string]$a['path'], 'String')", 'DeleteSubKeyTree('].map(at)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(script).toContain('proxcenter-vdi.lock')
  })

  it('writes the path of an entry last: without one it cannot be opened, so never without its rule', () => {
    const writes = [...script.matchAll(/\$entry\.(?:SetValue|DeleteValue)\('(\w+)'/g)].map(w => w[1])
    expect(writes.at(-1)).toBe('Path')
    expect(writes.filter(w => w === 'Path')).toHaveLength(1)
  })

  it('imposes the arguments before it says so, and says that there are none before it takes the old ones away', () => {
    const order = ["SetValue('RequiredCommandLine', [string]$a['args'], 'String')", "SetValue('CommandLineSetting', 2, 'DWord')", "SetValue('CommandLineSetting', 0, 'DWord')", "DeleteValue('RequiredCommandLine', $false)"].map(at)
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('is the only script that touches the allow list, and only deletes there what starts with pxc-', () => {
    const texts = Object.entries(scripts).filter((e): e is [string, string] => e[0].endsWith('_SCRIPT'))
    expect(texts.filter(([, s]) => s.includes('TSAppAllowList')).map(([k]) => k)).toEqual(['PUBLISH_APPS_SCRIPT'])
    const deletions = script.split('\n').filter(l => /Delete|Remove-|Clear-/.test(l))
    expect(deletions).toHaveLength(2)
    expect(deletions[0]).toContain("$entry.DeleteValue('RequiredCommandLine', $false)")
    expect(deletions[1]).toMatch(/^ *if \(\$name -clike 'pxc-\*' -and \$ours -notcontains \$name\) \{ \$entries\.DeleteSubKeyTree\(\$name, \$false\) \}$/)
  })
})

describe('changeServerMembers', () => {
  const { CHANGE_SERVER_MEMBERS_SCRIPT: script, ALLOW_DOMAIN_USER_SCRIPT: allow } = scripts
  const [alice, bob] = CHANGE.add.map(a => a.sid)
  const [carol] = CHANGE.remove
  const at = (text: string) => { expect(script, text).toContain(text); return script.indexOf(text) }

  it('says how each account asked for stands', async () => {
    for (const [members, removed] of [[{ [alice]: 'added', [bob]: 'there' }, [carol]], [{ [bob]: 'local_twin', [alice]: 'ours' }, []]] as const) {
      prints({ ok: true, members, removed, refused: {} })
      expect(await changeServerMembers(target, CHANGE, signal)).toEqual({ ok: true, members, removed, refused: {} })
    }
    expect(JSON.parse(m.exec.mock.calls[0][2])).toEqual(CHANGE)
    prints({ ok: true, members: {}, removed: [], refused: {} })
    expect(await changeServerMembers(target, { ...CHANGE, add: [] }, signal)).toEqual({ ok: true, members: {}, removed: [], refused: {} })
  })

  it('says who Windows refused to let in or to put out, by a code, and what became of the others', async () => {
    const members = { [alice]: 'added', [bob]: 'refused' }
    const refused = { [bob]: 'allow: PrincipalNotFound 0x80131500', [carol]: 'remove: AccessDenied 0x80070005' }
    prints({ ok: true, members, removed: [], refused })
    expect(await changeServerMembers(target, CHANGE, signal)).toEqual({ ok: true, members, removed: [], refused })
    prints({ ok: true, members, removed: [], refused: { [bob]: 'allow: Le membre bob' } })
    expect(await changeServerMembers(target, CHANGE, signal)).toEqual({ ok: true, members, removed: [], refused: { [bob]: 'script_failed' } })
  })

  it('takes the word about exactly the accounts asked for', async () => {
    const both = { [alice]: 'added', [bob]: 'added' }
    const code = 'allow: PrincipalNotFound 0x80131500'
    for (const [members, refused, removed = []] of [
      [{ [alice]: 'added' }, {}], [{}, {}], [{ ...both, [carol]: 'there' }, {}], [{ [alice]: 'added', [carol]: 'added' }, {}], [{ ...both, [bob]: 'hidden' }, {}], [{ ...both, [bob]: 'absent' }, {}], [{ ...both, [bob]: true }, {}],
      [null, {}], [undefined, {}], [[], {}], [['added', 'added'], {}],
      [both, undefined], [both, null], [both, []], [both, 'none'], [both, { [`${SID}-9999`]: code }], [both, { [carol]: 7 }],
      // Refused without a code, or with one and let in all the same.
      [{ ...both, [bob]: 'refused' }, {}], [{ ...both, [bob]: 'refused' }, { [carol]: code }], [both, { [bob]: code }],
      // Out, and nobody had asked for it, or refused at the same time.
      [both, {}, null], [both, {}, carol], [both, {}, [alice]], [both, {}, [7]], [both, { [carol]: code }, [carol]],
    ] as [unknown, unknown, unknown?][]) {
      prints({ ok: true, members, removed, refused })
      expect(await changeServerMembers(target, CHANGE, signal), JSON.stringify([members, refused, removed])).toEqual({ ok: false, detail: 'unreadable_answer' })
    }
  })

  it('tells a Windows that is starting and a domain out of reach as allowDomainUser does', async () => {
    for (const [detail, kept] of [
      ['domain: TimeoutException 0x80131505', AGENT_SILENT], ['members: TimeoutException 0x80131505', AGENT_SILENT], ['channel: starting 0x80131501', AGENT_SILENT],
      ['channel: win32_1311 0x80131501', 'channel: win32_1311 0x80131501'], ['domain: other_domain 0x80131501', 'domain: other_domain 0x80131501'],
      ['account: InvalidOperation 0x80131509', 'account: InvalidOperation 0x80131509'], ['members: Le membre alice existe', 'script_failed'],
    ]) {
      prints({ ok: false, detail })
      expect(await changeServerMembers(target, CHANGE, signal)).toEqual({ ok: false, detail: kept })
      expect(await allowDomainUser(target, ALLOW, signal)).toEqual({ ok: false, detail: kept })
    }
    expect(CHANNEL_DOWN.test('channel: win32_1311 0x80131501')).toBe(true)
  })

  it('runs nothing for more than 50, an account twice or both ways, or what is no account of a domain', async () => {
    const sids = (from: number, count: number) => Array.from({ length: count }, (_, i) => `${SID}-${from + i}`)
    const adds = (list: string[]) => list.map(sid => ({ sid, accountName: 'alice' }))
    for (const odd of [
      { add: adds(sids(2000, 51)) }, { remove: sids(3000, 51) }, { remove: [alice] }, { add: adds([alice, alice]) }, { remove: [`${SID}-1106`, `${SID}-1106`] },
      { domain: 'corp.test /x' }, { add: adds(['S-1-5-11']) }, { add: adds([SID]) }, { add: [{ sid: alice, accountName: ' ' }] }, { remove: ['S-1-5-32-544'] }, { remove: [''] },
    ]) expect(await changeServerMembers(target, { ...CHANGE, ...odd }, signal), JSON.stringify(odd).slice(0, 200)).toEqual({ ok: false, detail: 'invalid_input' })
    expect(m.exec).not.toHaveBeenCalled()
    const add = adds(sids(2000, 50))
    prints({ ok: true, members: Object.fromEntries(add.map(a => [a.sid, 'there'])), removed: [], refused: {} })
    expect(await changeServerMembers(target, { domain: 'corp.test', add, remove: sids(3000, 50) }, signal)).toMatchObject({ ok: true })
  })

  it('checks the domain, its channel and the members once for all, in the words of allowDomainUser, before it changes anything', () => {
    const part = (s: string, from: string, to: string) => s.slice(s.indexOf(from), s.indexOf(to))
    for (const [from, to] of [["$step = 'domain'", "$step = 'account'"], ["$step = 'channel'", "$step = 'members'"]]) {
      expect(part(allow, from, to).length).toBeGreaterThan(100)
      expect(part(script, from, to)).toBe(part(allow, from, to))
    }
    const members = part(allow, "$step = 'members'", "$member = 'absent'")
    expect(members).toContain('objectSid')
    const order = ["$step = 'domain'", 'Get-LocalUser', "$step = 'channel'", members, "$step = 'ours'", 'Remove-LocalGroupMember', 'Add-LocalGroupMember'].map(at)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(script).toContain('proxcenter-vdi.lock')
  })

  // What Windows remembers is what tells our entries from those of an administrator, whatever ProxCenter knows.
  const putting = () => script.slice(at("foreach ($sid in $in['remove'])"), at('$standing = @{}'))
  const letting = () => script.slice(at('$standing = @{}'))
  const inOrder = (text: string, ...parts: string[]) => {
    const found = parts.map(part => { expect(text).toContain(part); return text.indexOf(part) })
    expect(found).toEqual([...found].sort((a, b) => a - b))
  }

  it('keeps what it added in a key of ProxCenter that a restart leaves, beside the one of the publication', () => {
    expect(script).toContain(String.raw`$ours = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey('SOFTWARE\ProxCenter VDI Apps\Members')`)
    expect(script).not.toContain('Volatile')
    expect(scripts.PUBLISH_APPS_SCRIPT).toContain(String.raw`CreateSubKey('SOFTWARE\ProxCenter VDI Apps')`)
    expect(allow).not.toContain('ProxCenter VDI Apps')
  })

  it('puts out only what it had added, and forgets it once it is out', () => {
    inOrder(putting(), 'if ($null -eq $ours.GetValue($sid)) { continue }', 'Remove-LocalGroupMember', '$ours.DeleteValue($sid, $false)')
    // One that Windows would not put out is still ours; one that is not there is out already, and no news.
    expect(putting()).toMatch(/try \{ Remove-LocalGroupMember -SID \$group -Member \$sid; \$sid \}\n\s+catch \{\n\s+if \(\$_\.FullyQualifiedErrorId -notlike 'MemberNotFound\*'\) \{\n[^}]*(?:\{[^}]*\}[^}]*)*\$refused\[\$sid\] = 'remove: \{0\} 0x\{1:x8\}' -f \$id, \$e\.HResult\n\s+continue\n/)
    expect(script).toContain('$removed = @(foreach ($sid in $in[\'remove\'])')
  })

  it('writes an account down before it adds it, and says ours of one it had written down before this call', () => {
    inOrder(letting(), "$before = 'there'", "if ($null -ne $ours.GetValue($sid)) { $before = 'ours' }", 'if ($members -contains $sid) { $standing[$sid] = $before; continue }',
      "$ours.SetValue($sid, 1, 'DWord')", "try { Add-LocalGroupMember -SID $group -Member $sid; $standing[$sid] = 'added'; continue }", "$ours.DeleteValue($sid, $false)")
    // Its SID was not listed, and Windows says that it is there.
    expect(letting()).toMatch(/if \(\$_\.FullyQualifiedErrorId -like 'MemberExists\*'\) \{ \$standing\[\$sid\] = \$before \}/)
    // Refused, or an administrator's: not ours after all.
    expect(letting()).toMatch(/if \(\$standing\[\$sid\] -ne 'ours'\) \{ \$ours\.DeleteValue\(\$sid, \$false\) \}/)
  })

  it('goes on after an account Windows refuses, keeps a code for that one, and never says of it that it is in', () => {
    expect(letting()).toMatch(/\$refused\[\$sid\] = 'allow: \{0\} 0x\{1:x8\}' -f \$id, \$e\.HResult\n\s+\$standing\[\$sid\] = 'refused'\n/)
    expect(putting() + letting().slice(0, letting().indexOf('Answer'))).not.toMatch(/\bthrow\b/)
    expect(letting()).toContain('Answer @{ ok = $true; members = $standing; removed = $removed; refused = $refused }')
  })
})

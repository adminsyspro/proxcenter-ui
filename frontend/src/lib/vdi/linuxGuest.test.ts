/**
 * What ProxCenter runs inside a Linux desktop. The guest agent is faked at
 * agentExec, with the errors Proxmox writes; the scripts run for real in
 * linuxScripts.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ exec: vi.fn<(...a: any[]) => Promise<any>>(), pveFetch: vi.fn<(...a: any[]) => Promise<any>>() }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: m.pveFetch }))
vi.mock('@/lib/guestFileRestore/writers/agent', async original => ({ ...(await original<object>()), agentExec: m.exec }))

import { act, AGENT_SILENT, run } from './guestAgent'
import { configureLinux, desktopSystem, guestOs, linuxIdentity, linuxState } from './linuxGuest'

const target = { conn: { id: 'c1' } as any, node: 'pve1', vmid: 28643 }
const signal = new AbortController().signal
const MACHINE_ID = '0123456789abcdef0123456789abcdef'
const FINGERPRINT = `sha256:${Array(32).fill('0a').join(':')}`
const READY = { ok: true, state: 'running', system: 'Debian GNU/Linux 13 (trixie)', missing: [] as string[] }
const IDENTITY = { ok: true, computerName: 'vdi-1', machineId: MACHINE_ID, certFingerprint: FINGERPRINT, restarted: true }

const prints = (out: unknown, over = {}) => m.exec.mockResolvedValue({ exitcode: 0, out: `${typeof out === 'string' ? out : JSON.stringify(out)}\n`, err: '', truncated: false, ...over })
const breaks = (message: string) => m.exec.mockRejectedValue(new Error(message))
const configure = (computerName = 'vdi-1') => configureLinux(target, { computerName }, signal)

const SILENT = [
  'PVE 500 /x: {"message":"QEMU guest agent is not running\\n","data":null}',
  "PVE 500 /x: {\"message\":\"VM 28643 qga command 'guest-get-osinfo' failed - got timeout\\n\"}",
  'PVE 500 /x: {"message":"VM 28643 is not running\\n"}',
]
const DISABLED = 'PVE 500 /x: {"message":"Agent error: Command guest-exec has been disabled: the command is not allowed\\n"}'
const NO_MEMORY = 'PVE 500 /x: {"message":"Agent error: Guest agent command failed, error was \'Failed to fork (Cannot allocate memory)\'\\n"}'
const TOO_MANY = NO_MEMORY.replace('Cannot allocate memory', 'Resource temporarily unavailable')
const NO_PYTHON = 'PVE 500 /x: {"message":"Agent error: Guest agent command failed, error was \'Failed to execute child process “/usr/bin/python3” (No such file or directory)\'\\n"}'
const OUTAGE = 'PVE 595 /x: no route to host'

beforeEach(() => { m.exec.mockReset(); m.pveFetch.mockReset() })

describe('guestOs', () => {
  it.each([
    [{ id: 'mswindows', 'kernel-release': '26100' }, 'windows'],
    [{ id: 'debian', 'kernel-release': '6.12.48+deb13-amd64' }, 'linux'],
    [{ id: 'a-distribution-nobody-knows', 'kernel-release': '6.1' }, 'linux'],
    [{ id: 'freebsd', 'kernel-release': '14.2-RELEASE' }, 'other'],
    [{ 'kernel-release': '6.1' }, 'other'],
    [{ id: 'debian' }, 'other'],
  ])('reads %j as %s', async (result, type) => {
    m.pveFetch.mockResolvedValue({ result })
    expect(await guestOs(target, signal)).toEqual({ status: 'ok', type })
    expect(m.pveFetch).toHaveBeenCalledWith(target.conn, '/nodes/pve1/qemu/28643/agent/get-osinfo', { signal }, { timeoutMs: 15_000 })
  })

  it.each(SILENT)('is pending while the agent is silent: %s', async message => {
    m.pveFetch.mockRejectedValue(new Error(message))
    expect(await guestOs(target, signal)).toEqual({ status: 'pending' })
  })

  it('says why when the agent is too old, may not say, or says nothing', async () => {
    // Proxmox passes on the agent's error as a result, with a status of 200.
    for (const [error, detail] of [
      [{ class: 'CommandNotFound', desc: 'The command guest-get-osinfo has not been found' }, 'agent_too_old'],
      [{ class: 'CommandNotFound', desc: 'Command guest-get-osinfo has been disabled: the command is not allowed' }, 'agent_refused'],
      [{ class: 'GenericError', desc: 'The file of mallory has not been found' }, 'agent_refused'],
      [{}, 'agent_refused'],
    ] as const) {
      m.pveFetch.mockResolvedValue({ result: { error } })
      expect(await guestOs(target, signal), JSON.stringify(error)).toEqual({ status: 'pending', detail })
    }
    for (const empty of [null, {}, { result: {} }, { result: 'x' }]) {
      m.pveFetch.mockResolvedValue(empty)
      expect(await guestOs(target, signal)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    }
  })

  it('throws when Proxmox does not answer', async () => {
    m.pveFetch.mockRejectedValue(new Error(OUTAGE))
    await expect(guestOs(target, signal)).rejects.toThrow(OUTAGE)
  })
})

describe('every script', () => {
  const calls = [() => linuxState(target, signal), () => linuxIdentity(target, signal), configure]

  it('is run by python alone, its values only on standard input', async () => {
    prints({ ok: true })
    for (const call of calls) await call()
    for (const [, command] of m.exec.mock.calls) {
      expect(command.slice(0, 3)).toEqual(['/usr/bin/python3', '-I', '-c'])
      expect(command).toHaveLength(4)
      expect(command[3]).not.toContain('vdi-1')
    }
    expect(m.exec.mock.calls.map(c => c[2])).toEqual([undefined, undefined, '{"computerName":"vdi-1"}'])
  })

  it.each(SILENT)('leaves a silent agent pending, or agent_silent: %s', async message => {
    breaks(message)
    expect(await linuxState(target, signal)).toEqual({ status: 'pending' })
    expect(await linuxIdentity(target, signal)).toEqual({ status: 'pending' })
    expect(await configure()).toEqual({ ok: false, detail: AGENT_SILENT })
  })

  it('says so when the agent may not run commands', async () => {
    breaks(DISABLED)
    expect(await linuxState(target, signal)).toEqual({ status: 'missing', missing: ['guest-exec'] })
    expect(await linuxIdentity(target, signal)).toEqual({ status: 'pending', detail: 'agent_refused' })
    expect(await configure()).toEqual({ ok: false, detail: 'agent_refused' })
  })

  it('throws when Proxmox does not answer', async () => {
    breaks(OUTAGE)
    for (const call of calls) await expect(call()).rejects.toThrow(OUTAGE)
  })

  it.each(['', 'hello', '{"ok":true}\n{"ok":true}', '[]', '{"ok":"true"}'])('fails when its answer is not one JSON line: %j', async out => {
    prints(out)
    expect(await linuxState(target, signal)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    expect(await linuxIdentity(target, signal)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    expect(await configure()).toEqual({ ok: false, detail: 'unreadable_answer' })
  })

  it('passes on a step and a code, and no other text of the guest', async () => {
    for (const [detail, kept] of [['certificate: exit 0x00000001', 'certificate: exit 0x00000001'], ['mallory was here', 'script_failed']]) {
      prints({ ok: false, detail })
      expect(await linuxState(target, signal)).toEqual({ status: 'pending', detail: kept })
      expect(await linuxIdentity(target, signal)).toEqual({ status: 'pending', detail: kept })
      expect(await configure()).toEqual({ ok: false, detail: kept })
    }
  })
})

describe('linuxState', () => {
  it.each(['running', 'degraded'])('is ready when the system is %s', async state => {
    prints({ ...READY, state })
    expect(await linuxState(target, signal)).toEqual({ status: 'ready', system: READY.system })
  })

  it('is pending while the system starts, whatever is missing by then', async () => {
    prints({ ...READY, state: 'starting', missing: ['dconf'] })
    expect(await linuxState(target, signal)).toEqual({ status: 'pending', detail: 'system_starting' })
  })

  it('names what is missing, from its own list only', async () => {
    prints({ ...READY, missing: ['gnome-remote-desktop', 'dconf'] })
    expect(await linuxState(target, signal)).toEqual({ status: 'missing', missing: ['gnome-remote-desktop', 'dconf'] })
    for (const odd of [{ missing: ['mallory'] }, { missing: 'dconf' }, { missing: [7] }, { system: '' }, { state: 'mallory' }, { state: null }]) {
      prints({ ...READY, ...odd })
      expect(await linuxState(target, signal), JSON.stringify(odd)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    }
  })

  it('takes the word of the agent for a missing python3', async () => {
    breaks(NO_PYTHON)
    expect(await linuxState(target, signal)).toEqual({ status: 'missing', missing: ['python3'] })
    for (const message of [NO_MEMORY, TOO_MANY]) {
      breaks(message)
      expect(await linuxState(target, signal), message).toEqual({ status: 'pending', detail: 'agent_refused' })
    }
    breaks(NO_PYTHON.replace('No such file or directory', 'Permission denied'))
    expect(await linuxState(target, signal)).toEqual({ status: 'pending', detail: 'agent_refused' })
  })
})

describe('configureLinux', () => {
  it('answers ok', async () => {
    prints({ ok: true })
    expect(await configure()).toEqual({ ok: true })
  })

  it.each(['lock: busy 0x00000001', 'restart: restart_pending 0x00000001'])('is as good as unanswered while an earlier run is at work, or its restart: %s', async detail => {
    prints({ ok: false, detail })
    expect(await configure()).toEqual({ ok: false, detail: AGENT_SILENT })
  })

  it('runs nothing for what is no host name', async () => {
    for (const name of ['', 'a'.repeat(64), '-vdi', 'vdi-', 'vdi_1', 'vdi.corp', 'vdi 1', 'vdi-1\n', 'vdi/CN=x']) {
      expect(await configure(name), name).toEqual({ ok: false, detail: 'invalid_computer_name' })
    }
    expect(m.exec).not.toHaveBeenCalled()
  })
})

describe('linuxIdentity', () => {
  it('gives the machine id for a SID, and a restart for a listener', async () => {
    prints(IDENTITY)
    expect(await linuxIdentity(target, signal)).toEqual({ status: 'ok', computerName: 'vdi-1', machineSid: MACHINE_ID, certFingerprint: FINGERPRINT, rdpListening: true })
    prints({ ...IDENTITY, restarted: false })
    expect(await linuxIdentity(target, signal)).toMatchObject({ status: 'ok', rdpListening: false })
  })

  it('takes nothing odd', async () => {
    for (const odd of [{ computerName: '' }, { machineId: 'uninitialized' }, { machineId: MACHINE_ID.toUpperCase() }, { machineId: `${MACHINE_ID}\n` }, { certFingerprint: '0a' }, { restarted: null }]) {
      prints({ ...IDENTITY, ...odd })
      expect(await linuxIdentity(target, signal), JSON.stringify(odd)).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    }
  })
})

describe('desktopSystem', () => {
  it('tells the system from the id that was stored', () => {
    expect(desktopSystem('S-1-5-21-2987437401-4163255809-3708955113')).toBe('windows')
    expect(desktopSystem(MACHINE_ID)).toBe('linux')
    for (const other of [null, '', 'S-1-', MACHINE_ID.slice(1), `${MACHINE_ID}0`, `x${MACHINE_ID}`]) expect(desktopSystem(other), String(other)).toBeNull()
  })
})

describe('a secret given to any script', () => {
  const SECRET = 'pW9"\\é-of-a-desktop'
  const spelled = [SECRET, JSON.stringify(SECRET).slice(1, -1), JSON.stringify(SECRET).slice(1, -1).replace('é', '\\u00e9')]

  it.each(spelled)('never comes back in a text: %s', async echo => {
    const command = ['/usr/bin/python3', '-I', '-c', 'pass']
    prints({ ok: false, detail: `credentials: ${echo}` })
    expect(await run(target, command, signal, 1000, { password: SECRET }, SECRET)).toEqual({ kind: 'failed', detail: 'script_failed' })
    expect(await act(target, command, { password: SECRET }, SECRET, signal)).toEqual({ ok: false, detail: 'script_failed' })
    breaks(`PVE 400 /x: bad value ${echo}`)
    await expect(act(target, command, { password: SECRET }, SECRET, signal)).rejects.toThrow(/^Proxmox refused the guest command$/)
  })
})

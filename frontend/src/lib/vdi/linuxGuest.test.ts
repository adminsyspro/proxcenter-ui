/**
 * What ProxCenter runs inside a Linux desktop. The guest agent is faked at
 * agentExec, with the errors Proxmox writes; the scripts run for real in
 * linuxScripts.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ exec: vi.fn<(...a: any[]) => Promise<any>>(), pveFetch: vi.fn<(...a: any[]) => Promise<any>>() }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: m.pveFetch }))
vi.mock('@/lib/guestFileRestore/writers/agent', async original => ({ ...(await original<object>()), agentExec: (await import('./__tests__/fakeAgent')).repeatsAsk(m.exec) }))

import { act, AGENT_SILENT, run } from './guestAgent'
import { configureLinux, desktopSystem, ensureLinuxAccount, guestOs, linuxIdentity, linuxSealState, linuxSource, linuxState, startLinuxSeal } from './linuxGuest'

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

describe('linuxSource', () => {
  const SOUND = { ok: true, state: 'running', refusal: null as string | null, missing: [] as string[] }
  const source = (cloudDrive = false) => linuxSource(target, { cloudDrive }, signal)

  it('is ready when nothing is said against it, and says whether there is a drive on standard input only', async () => {
    for (const cloudDrive of [true, false]) {
      m.exec.mockClear()
      prints({ ...SOUND, state: cloudDrive ? 'running' : 'degraded' })
      expect(await source(cloudDrive)).toEqual({ status: 'ready' })
      const [, command, stdin] = m.exec.mock.calls[0]
      expect(command.slice(0, 3)).toEqual(['/usr/bin/python3', '-I', '-c'])
      expect(command).toHaveLength(4)
      expect(stdin).toBe(`{"cloudDrive":${cloudDrive}}`)
    }
  })

  it.each(['build_linux_unsupported', 'build_disk_encrypted', 'build_used_desktop', 'build_domain_joined', 'build_fixed_network'])('is refused by its code alone: %s', async code => {
    prints({ ...SOUND, refusal: code, extra: 'mallory' })
    expect(await source()).toEqual({ status: 'refused', code })
    // What is missing too does not change what is said first.
    prints({ ...SOUND, refusal: code, missing: ['dconf'] })
    expect(await source()).toEqual({ status: 'refused', code })
  })

  it('names what is missing', async () => {
    prints({ ...SOUND, refusal: 'build_linux_incomplete', missing: ['gnome-shell', 'dconf'] })
    expect(await source()).toEqual({ status: 'refused', code: 'build_linux_incomplete', detail: 'gnome-shell, dconf' })
  })

  it('takes the word of the agent for a missing python3, and for commands it may not run', async () => {
    for (const [message, detail] of [[NO_PYTHON, 'python3'], [DISABLED, 'guest-exec']]) {
      breaks(message)
      expect(await source()).toEqual({ status: 'refused', code: 'build_linux_incomplete', detail })
    }
    for (const message of [NO_MEMORY, TOO_MANY]) {
      breaks(message)
      expect(await source(), message).toEqual({ status: 'pending', detail: 'agent_refused' })
    }
  })

  it('is pending while the system starts, whatever is said of it by then', async () => {
    prints({ ...SOUND, state: 'starting', refusal: 'build_linux_incomplete', missing: ['dconf'] })
    expect(await source()).toEqual({ status: 'pending', detail: 'system_starting' })
  })

  it('waits for no system that will not do, started or not', async () => {
    for (const state of ['starting', 'offline', 'unknown']) {
      prints({ ...SOUND, state, refusal: 'build_linux_unsupported' })
      expect(await source(), state).toEqual({ status: 'refused', code: 'build_linux_unsupported' })
    }
  })

  it.each(SILENT)('is pending while the agent is silent: %s', async message => {
    breaks(message)
    expect(await source()).toEqual({ status: 'pending' })
  })

  it.each([
    { refusal: 'mallory' }, { refusal: 'build_not_linux' }, { refusal: '' }, { refusal: undefined }, { refusal: ['build_used_desktop'] }, { state: 'mallory' }, { state: null },
    { refusal: 'build_linux_incomplete' }, { missing: ['dconf'] }, { refusal: 'build_linux_incomplete', missing: ['mallory'] }, { refusal: 'build_linux_incomplete', missing: 'dconf' },
    { refusal: 'build_linux_incomplete', missing: ['dconf', 'dconf'] }, { refusal: 'build_used_desktop', missing: ['mallory'] },
  ])('takes nothing odd: %j', async odd => {
    prints({ ...SOUND, ...odd })
    expect(await source()).toEqual({ status: 'pending', detail: 'unreadable_answer' })
  })

  it('takes no answer that is cut, of several lines, or no JSON', async () => {
    prints(SOUND, { truncated: true })
    expect(await source()).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    prints(SOUND, { exitcode: 1 })
    expect(await source()).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    for (const out of ['', 'mallory', `${JSON.stringify(SOUND)}\n${JSON.stringify(SOUND)}`]) {
      prints(out)
      expect(await source(), out).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    }
  })

  it('passes on a step and a code, and no other text of the guest', async () => {
    for (const [detail, kept] of [['pieces: TimeoutExpired 0x00000000', 'pieces: TimeoutExpired 0x00000000'], ['mallory was here', 'script_failed']]) {
      prints({ ok: false, detail })
      expect(await source()).toEqual({ status: 'pending', detail: kept })
    }
  })

  it('throws when Proxmox does not answer', async () => {
    breaks(OUTAGE)
    await expect(source()).rejects.toThrow(OUTAGE)
  })
})

describe('startLinuxSeal', () => {
  const seal = (cloudDrive = false) => startLinuxSeal(target, { cloudDrive }, signal)

  it('sends whether there is a drive, on standard input only', async () => {
    prints({ ok: true })
    for (const cloudDrive of [true, false]) {
      m.exec.mockClear()
      expect(await seal(cloudDrive)).toEqual({ ok: true })
      expect(m.exec.mock.calls[0][1].slice(0, 3)).toEqual(['/usr/bin/python3', '-I', '-c'])
      expect(m.exec.mock.calls[0][2]).toBe(`{"cloudDrive":${cloudDrive}}`)
    }
  })

  it.each(SILENT)('may have started when the agent is silent: %s', async message => {
    breaks(message)
    expect(await seal()).toEqual({ ok: false, detail: AGENT_SILENT })
  })

  it('may have started when another request is at work', async () => {
    prints({ ok: false, detail: 'lock: busy 0x00000001' })
    expect(await seal()).toEqual({ ok: false, detail: AGENT_SILENT })
  })

  it('passes on a step and a code, and no other text of the guest', async () => {
    for (const [detail, kept] of [['launch: exit 0x00000001', 'launch: exit 0x00000001'], ['mallory was here', 'script_failed']]) {
      prints({ ok: false, detail })
      expect(await seal()).toEqual({ ok: false, detail: kept })
    }
    breaks(DISABLED)
    expect(await seal()).toEqual({ ok: false, detail: 'agent_refused' })
    breaks(OUTAGE)
    await expect(seal()).rejects.toThrow(OUTAGE)
  })
})

describe('linuxSealState', () => {
  const CLEAN = { ok: true, state: 'sealed', left: [] as string[], detail: '' }
  const state = () => linuxSealState(target, signal)

  it('is sealed, at work, or not started', async () => {
    prints(CLEAN)
    expect(await state()).toEqual({ status: 'sealed' })
    prints({ ...CLEAN, state: 'running' })
    expect(await state()).toEqual({ status: 'pending' })
    prints({ ...CLEAN, state: 'inactive' })
    expect(await state()).toEqual({ status: 'pending', detail: 'not_started' })
  })

  it('writes in the log of ProxCenter that something was erased without being written over', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      for (const unlinked of [undefined, false, 'mallory']) {
        prints({ ...CLEAN, unlinked })
        expect(await state()).toEqual({ status: 'sealed' })
      }
      expect(warn).not.toHaveBeenCalled()
      prints({ ...CLEAN, unlinked: true })
      expect(await state()).toEqual({ status: 'sealed' })
      expect(warn).toHaveBeenCalledOnce()
      expect(warn.mock.calls[0].join(' ')).toMatch(/VMID 28643\b.*connection c1\b/)
    } finally {
      warn.mockRestore()
    }
  })

  it('names what is left, or the step that failed', async () => {
    prints({ ...CLEAN, state: 'failed', left: ['ssh_keys', 'machine_id'], detail: 'verify: left 0x00000002' })
    expect(await state()).toEqual({ status: 'failed', detail: 'ssh_keys, machine_id' })
    for (const [detail, kept] of [['packages: packages_busy 0x00000001', 'packages: packages_busy 0x00000001'], ['mallory was here', 'script_failed'], ['', 'script_failed']]) {
      prints({ ...CLEAN, state: 'failed', detail })
      expect(await state()).toEqual({ status: 'failed', detail: kept })
    }
  })

  it.each([
    { left: ['ssh_keys'] }, { detail: 'verify: left 0x00000001' }, { state: 'mallory' }, { state: null }, { left: undefined }, { left: 'ssh_keys' }, { detail: 7 },
    { state: 'failed', left: ['mallory'] }, { state: 'failed', left: [['ssh_keys']] }, { state: 'failed', left: ['ssh_keys', 'ssh_keys'] }, { state: 'running', left: ['ssh_keys'] },
  ])('takes nothing odd, least of all for sealed: %j', async odd => {
    prints({ ...CLEAN, ...odd })
    expect(await state()).toEqual({ status: 'pending', detail: 'unreadable_answer' })
  })

  it('is pending without an answer, or when the look itself failed', async () => {
    breaks(SILENT[0])
    expect(await state()).toEqual({ status: 'pending' })
    for (const [detail, kept] of [['look: link 0x00000000', 'look: link 0x00000000'], ['mallory was here', 'script_failed']]) {
      prints({ ok: false, detail })
      expect(await state()).toEqual({ status: 'pending', detail: kept })
    }
    prints(CLEAN, { truncated: true })
    expect(await state()).toEqual({ status: 'pending', detail: 'unreadable_answer' })
    breaks(OUTAGE)
    await expect(state()).rejects.toThrow(OUTAGE)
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

describe('ensureLinuxAccount', () => {
  const PASSWORD = 'pA5s.word-of_THE.desktop-0123456'
  const INPUT = { marker: 'ProxCenter VDI d1', names: ['alice', 'alice-2'], fullName: 'Alice \uae40', password: PASSWORD, storedName: 'a-martin' as string | null, start: false }
  const ensure = (over = {}) => ensureLinuxAccount(target, { ...INPUT, ...over }, signal)

  it('gives the script its values on standard input only, and takes the name it knows', async () => {
    prints({ ok: true, name: 'a-martin', signedOut: false })
    expect(await ensure()).toEqual({ ok: true, name: 'a-martin', signedOut: false })
    const [, command, stdin] = m.exec.mock.calls[0]
    expect(command.slice(0, 3)).toEqual(['/usr/bin/python3', '-I', '-c'])
    for (const value of [PASSWORD, 'alice', INPUT.marker]) expect(command.join(' ')).not.toContain(value)
    expect(JSON.parse(stdin)).toEqual({ marker: INPUT.marker, names: INPUT.names, fullName: INPUT.fullName, password: PASSWORD, start: false })
    prints({ ok: true, name: 'alice-2', signedOut: true })
    expect(await ensure()).toEqual({ ok: true, name: 'alice-2', signedOut: true })
  })

  it('is to be asked again while an earlier run is at work', async () => {
    prints({ ok: false, detail: 'lock: busy 0x00000001' })
    expect(await ensure()).toEqual({ ok: false, detail: AGENT_SILENT })
  })

  it.each(['wait: listener 0x00000001', 'wait: session 0x00000001', 'wait: stopping 0x00000001', 'service: TimeoutExpired 0x00000000'])('is to be asked again, and says why: %s', async detail => {
    prints({ ok: false, detail })
    expect(await ensure()).toEqual({ ok: false, detail: AGENT_SILENT, why: detail })
  })

  it.each(['wait: mallory was here', 'mallory: TimeoutExpired was here'])('says why by a code alone: %s', async detail => {
    prints({ ok: false, detail })
    expect(await ensure()).toEqual({ ok: false, detail: AGENT_SILENT, why: 'script_failed' })
  })

  it('says a step and a code, never what else the guest says, nor the password', async () => {
    for (const [detail, kept] of [['create: no_free_name 0x00000000', 'create: no_free_name 0x00000000'], ['mallory was here', 'script_failed'], [`credentials: ${PASSWORD}`, 'script_failed']]) {
      prints({ ok: false, detail })
      expect(await ensure()).toEqual({ ok: false, detail: kept })
    }
    breaks(`PVE 400 /x: bad value ${PASSWORD}`)
    await expect(ensure()).rejects.toThrow(/^Proxmox refused the guest command$/)
  })

  it('takes no name but its own, and nothing odd', async () => {
    for (const name of ['mallory', 'ALICE']) {
      prints({ ok: true, name, signedOut: false })
      expect(await ensure()).toEqual({ ok: false, detail: 'unexpected_name: a-martin expected' })
    }
    for (const odd of [{}, { name: 7, signedOut: false }, { name: 'alice' }, { name: 'alice', signedOut: 'no' }]) {
      prints({ ok: true, ...odd })
      expect(await ensure(), JSON.stringify(odd)).toEqual({ ok: false, detail: 'unreadable_answer' })
    }
    // It was told to open the session.
    prints({ ok: true, name: 'alice', signedOut: true })
    expect(await ensure({ start: true })).toEqual({ ok: false, detail: 'unreadable_answer' })
  })

  it('runs nothing for a name Linux would not take, or a password a terminal would change', async () => {
    for (const over of [{ names: [] }, { names: ['Alice'] }, { names: ['-r'] }, { names: ['a:b'] }, { names: ['a\n'] }, { marker: ' ' }, { password: '' }, { password: 'a\x03b' }, { password: 'a b' }]) {
      expect(await ensure(over), JSON.stringify(over)).toEqual({ ok: false, detail: 'invalid_input' })
    }
    expect(m.exec).not.toHaveBeenCalled()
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

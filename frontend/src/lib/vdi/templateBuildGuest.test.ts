/** roadmap#285: what a template build asks of the system in its copy. */
import { describe, expect, it, vi } from 'vitest'

import type { VdiReconcilerDeps } from './reconciler'
import { buildGuest, linuxBuild, windowsBuild } from './templateBuildGuest'

const OWNER = { connectionId: 'c1', tenantId: 'default' }
const VM = { vmid: 500, node: 'pve1', name: 'win-tpl' }
const PRO = { status: 'ready', edition: 'Professional', build: 26100, domainJoined: false, bitlocker: false }

function fakes(state: unknown = PRO) {
  const windowsState = vi.fn(async () => state)
  const startSysprep = vi.fn(async (..._: unknown[]) => ({ ok: true }) as unknown)
  const sysprepState = vi.fn(async () => ({ status: 'sealed' }) as unknown)
  const guestOs = vi.fn(async () => ({ status: 'ok', type: 'linux' }) as unknown)
  const linuxSource = vi.fn(async (..._: unknown[]) => ({ status: 'ready' }) as unknown)
  const startLinuxSeal = vi.fn(async (..._: unknown[]) => ({ ok: true }) as unknown)
  const linuxSealState = vi.fn(async () => ({ status: 'sealed' }) as unknown)
  return {
    windowsState, startSysprep, sysprepState, guestOs, linuxSource, startLinuxSeal, linuxSealState,
    windows: [windowsState, startSysprep, sysprepState], linux: [guestOs, linuxSource, startLinuxSeal, linuxSealState],
    deps: { windowsState, builds: { startSysprep, sysprepState, guestOs, linuxSource, startLinuxSeal, linuxSealState } } as unknown as VdiReconcilerDeps,
  }
}

describe('buildGuest', () => {
  it.each([null, 'windows', 'windows_server'])('%s: Windows', async system => {
    const f = fakes()
    const guest = buildGuest(f.deps, { system })
    expect(await guest.look(OWNER, VM, {})).toEqual({ status: 'ready', system: 'windows', systemName: 'Windows 11' })
    expect(await guest.startSeal(OWNER, VM, {})).toEqual({ ok: true })
    expect(await guest.sealState(OWNER, VM)).toEqual({ status: 'sealed' })
    for (const ask of f.windows) expect((ask.mock.calls[0] as unknown[]).slice(0, 2)).toEqual([OWNER, VM])
    for (const ask of f.linux) expect(ask).not.toHaveBeenCalled()
    expect(guest.timeoutCode).toBe('build_sysprep_timeout')
  })

  it('linux: Linux', async () => {
    const f = fakes()
    const guest = buildGuest(f.deps, { system: 'linux' })
    expect(await guest.look(OWNER, VM, {})).toEqual({ status: 'ready' })
    expect(await guest.startSeal(OWNER, VM, {})).toEqual({ ok: true })
    expect(await guest.sealState(OWNER, VM)).toEqual({ status: 'sealed' })
    for (const ask of f.linux) expect((ask.mock.calls[0] as unknown[]).slice(0, 2)).toEqual([OWNER, VM])
    for (const ask of f.windows) expect(ask).not.toHaveBeenCalled()
    expect([guest.failureCode('leases, journal'), guest.timeoutCode]).toEqual(['build_seal_failed', 'build_seal_timeout'])
  })

  it.each(['Linux', 'Windows', '', 'toString'])('%j, a system it does not know: refused, and nothing is asked of the copy', async system => {
    const f = fakes()
    const guest = buildGuest(f.deps, { system })
    expect(await guest.look(OWNER, VM, {})).toEqual({ status: 'refused', code: 'build_not_windows' })
    expect(guest.refused).toBe('build_not_windows')
    expect(await guest.startSeal(OWNER, VM, {})).toEqual({ ok: false, detail: '' })
    expect(await guest.sealState(OWNER, VM)).toEqual({ status: 'failed', detail: '' })
    expect([guest.failureCode(''), guest.timeoutCode]).toEqual(['build_not_windows', 'build_not_windows'])
    for (const ask of [...f.windows, ...f.linux]) expect(ask).not.toHaveBeenCalled()
  })
})

describe('windowsBuild', () => {
  const look = (state: unknown) => windowsBuild(fakes(state).deps).look(OWNER, VM, {})

  it('says which Windows the copy has, also of one it refuses', async () => {
    expect(await look({ ...PRO, edition: 'ServerStandard' })).toEqual({ status: 'ready', system: 'windows_server', systemName: 'Windows Server 2025' })
    expect(await look({ ...PRO, edition: 'ServerStandard', domainJoined: true })).toEqual({ status: 'refused', code: 'build_domain_joined', system: 'windows_server' })
    expect(await look({ ...PRO, bitlocker: true })).toEqual({ status: 'refused', code: 'build_bitlocker', system: 'windows' })
  })

  it('refuses another system without naming it, and waits for one that says nothing yet', async () => {
    expect(await look({ status: 'not_windows' })).toEqual({ status: 'refused', code: 'build_not_windows' })
    expect(await look({ status: 'pending', detail: 'agent_refused' })).toEqual({ status: 'pending', detail: 'agent_refused' })
  })

  it('draws a new administrator password at each start, without the name of the account', async () => {
    const f = fakes()
    const guest = windowsBuild(f.deps)
    await guest.startSeal(OWNER, VM, {})
    await guest.startSeal(OWNER, VM, {})
    const [first, second] = f.startSysprep.mock.calls.map(c => String(c[2]))
    expect(first).not.toBe(second)
    for (const password of [first, second]) {
      expect(password.length).toBeGreaterThanOrEqual(20)
      expect(password).not.toMatch(/administrat(or|eur)|administrador/i)
    }
  })

  it('gives the answers of Sysprep as they are', async () => {
    const f = fakes()
    f.startSysprep.mockResolvedValue({ ok: false, detail: 'agent_silent' })
    expect(await windowsBuild(f.deps).startSeal(OWNER, VM, {})).toEqual({ ok: false, detail: 'agent_silent' })
    for (const state of [{ status: 'pending' }, { status: 'failed', detail: 'why' }]) {
      f.sysprepState.mockResolvedValue(state)
      expect(await windowsBuild(f.deps).sealState(OWNER, VM)).toEqual(state)
    }
  })

  it('tells a Windows that was sealed too many times from any other failure', () => {
    const { failureCode } = windowsBuild(fakes().deps)
    expect(failureCode('SYSPRP RunExternalDlls: SLReArmWindows failed,\r\nhr = 0xC004D307[gle=0x0]')).toBe('build_sysprep_limit')
    expect(failureCode('SYSPRP Package Contoso.App was installed for a user')).toBe('build_sysprep_failed')
  })
})

describe('linuxBuild', () => {
  it.each([[{ ide2: 'local-lvm:vm-500-cloudinit,media=cdrom' }, true], [{}, false]])('says of a copy with %j whether it has a drive for cloud-init: %s', async (config, cloudDrive) => {
    const f = fakes()
    const guest = linuxBuild(f.deps)
    await guest.look(OWNER, VM, config)
    await guest.startSeal(OWNER, VM, config)
    for (const ask of [f.linuxSource, f.startLinuxSeal]) expect(ask).toHaveBeenCalledExactlyOnceWith(OWNER, VM, cloudDrive)
  })

  it.each(['windows', 'other'])('refuses a copy whose agent says %s, and asks nothing more', async type => {
    const f = fakes()
    f.guestOs.mockResolvedValue({ status: 'ok', type })
    expect(await linuxBuild(f.deps).look(OWNER, VM, {})).toEqual({ status: 'refused', code: 'build_not_linux' })
    expect(f.linuxSource).not.toHaveBeenCalled()
  })

  it('waits for a silent agent, and asks the copy itself when its agent cannot tell its system', async () => {
    const f = fakes()
    f.guestOs.mockResolvedValue({ status: 'pending' })
    expect(await linuxBuild(f.deps).look(OWNER, VM, {})).toEqual({ status: 'pending' })
    expect(f.linuxSource).not.toHaveBeenCalled()
    f.linuxSource.mockResolvedValue({ status: 'refused', code: 'build_linux_incomplete', detail: 'python3' })
    for (const detail of ['agent_too_old', 'agent_refused', 'unreadable_answer']) {
      f.guestOs.mockResolvedValue({ status: 'pending', detail })
      expect(await linuxBuild(f.deps).look(OWNER, VM, {})).toEqual({ status: 'refused', code: 'build_linux_incomplete', detail: 'python3' })
    }
  })
})

/** roadmap#285: what a template build asks of the system in its copy. */
import { describe, expect, it, vi } from 'vitest'

import type { VdiReconcilerDeps } from './reconciler'
import { buildGuest, windowsBuild } from './templateBuildGuest'

const OWNER = { connectionId: 'c1', tenantId: 'default' }
const VM = { vmid: 500, node: 'pve1', name: 'win-tpl' }
const PRO = { status: 'ready', edition: 'Professional', build: 26100, domainJoined: false, bitlocker: false }

function fakes(state: unknown = PRO) {
  const windowsState = vi.fn(async () => state)
  const startSysprep = vi.fn(async (..._: unknown[]) => ({ ok: true }) as unknown)
  const sysprepState = vi.fn(async () => ({ status: 'sealed' }) as unknown)
  return { windowsState, startSysprep, sysprepState, deps: { windowsState, builds: { startSysprep, sysprepState } } as unknown as VdiReconcilerDeps }
}

describe('buildGuest', () => {
  it.each([null, 'windows', 'windows_server'])('%s: Windows', async system => {
    const f = fakes()
    const guest = buildGuest(f.deps, { system })
    expect(await guest.look(OWNER, VM, {})).toEqual({ status: 'ready', system: 'windows' })
    expect(await guest.startSeal(OWNER, VM)).toEqual({ ok: true })
    expect(await guest.sealState(OWNER, VM)).toEqual({ status: 'sealed' })
    for (const ask of [f.windowsState, f.startSysprep, f.sysprepState]) expect(ask.mock.calls[0].slice(0, 2)).toEqual([OWNER, VM])
    expect(guest.timeoutCode).toBe('build_sysprep_timeout')
  })

  it.each(['linux', 'Windows', '', 'toString'])('%j, a system it does not know: refused, and nothing is asked of the copy', async system => {
    const f = fakes()
    const guest = buildGuest(f.deps, { system })
    expect(await guest.look(OWNER, VM, {})).toEqual({ status: 'refused', code: 'build_not_windows' })
    expect(await guest.startSeal(OWNER, VM)).toEqual({ ok: false, detail: 'unknown_system' })
    expect(await guest.sealState(OWNER, VM)).toEqual({ status: 'failed', detail: 'unknown_system' })
    expect([guest.failureCode('unknown_system'), guest.timeoutCode]).toEqual(['build_not_windows', 'build_not_windows'])
    for (const ask of [f.windowsState, f.startSysprep, f.sysprepState]) expect(ask).not.toHaveBeenCalled()
  })
})

describe('windowsBuild', () => {
  const look = (state: unknown) => windowsBuild(fakes(state).deps).look(OWNER, VM, {})

  it('says which Windows the copy has, also of one it refuses', async () => {
    expect(await look({ ...PRO, edition: 'ServerStandard' })).toEqual({ status: 'ready', system: 'windows_server' })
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
    await guest.startSeal(OWNER, VM)
    await guest.startSeal(OWNER, VM)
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
    expect(await windowsBuild(f.deps).startSeal(OWNER, VM)).toEqual({ ok: false, detail: 'agent_silent' })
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

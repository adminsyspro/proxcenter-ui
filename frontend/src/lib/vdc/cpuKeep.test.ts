import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ pve: vi.fn(), wait: vi.fn(), after: [] as Array<() => Promise<void>> }))
vi.mock('next/server', async io => ({ ...(await io<typeof import('next/server')>()), after: (fn: () => Promise<void>) => { h.after.push(fn) } }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: unknown[]) => h.pve(...a) }))
vi.mock('@/lib/proxmox/tasks', () => ({ waitForTask: (...a: unknown[]) => h.wait(...a) }))

import type { VdcComputePolicy } from './computePolicy'
import { cpuBusy, cpuHeld, cpuHold, cpuRestoreParams, cpuToKeep, keepGuestCpu, resetCpuHolds, type KeptCpu } from './cpuKeep'

const locked: VdcComputePolicy = { cpuModelMode: 'unrestricted', cpuAllowedModels: [], cpuDefaultModel: null, cpuAdvancedSettings: false }
const models = (mode: 'selected' | 'custom', allowed: string[] = []): VdcComputePolicy => ({ cpuModelMode: mode, cpuAllowedModels: allowed, cpuDefaultModel: null, cpuAdvancedSettings: true })

type Config = Record<string, unknown>
const keep = (policy: VdcComputePolicy | null, now: Config, sources: Config[], type: 'qemu' | 'lxc' = 'qemu') =>
  cpuToKeep({ conn: {} as any, connectionId: 'c1', node: 'pve1', type, vmid: 101, policy, now, sources, held: undefined })

beforeEach(() => {
  h.after.length = 0
  h.pve.mockReset()
  h.wait.mockReset().mockResolvedValue(undefined)
  resetCpuHolds()
})

describe('cpuToKeep', () => {
  it('is nothing without a policy, or where the tenant may set them itself', async () => {
    expect(await keep(null, { cpulimit: '1' }, [{}])).toBeNull()
    expect(await keep({ ...locked, cpuAdvancedSettings: true }, { cpulimit: '1' }, [{}])).toBeNull()
  })

  it('is what the older config changes, and only that', async () => {
    expect(await keep(locked, { cpulimit: '1', cpuunits: 50, numa: 0 }, [{ cpuunits: 50 }])).toEqual({ cpulimit: '1' })
    expect(await keep(locked, { cpulimit: '1' }, [{ cpulimit: 1 }])).toBeNull()
  })

  it('takes off what only the older config has', async () => {
    expect(await keep(locked, {}, [{ cpulimit: '4', cpuunits: 5000, numa: 1 }])).toEqual({ cpulimit: null, cpuunits: null, numa: null })
  })

  it('sees no difference between a neutral value and none', async () => {
    expect(await keep(locked, { cpulimit: '0', numa: 0 }, [{}])).toBeNull()
  })

  it('judges every config the copy may take', async () => {
    expect(await keep(locked, { cpulimit: '1' }, [{ cpulimit: '1' }, {}])).toEqual({ cpulimit: '1' })
  })

  it('leaves out of a container what it does not have', async () => {
    const all = { ...locked, cpuModelMode: 'selected' as const, cpuAllowedModels: ['x86-64-v2-AES'] }
    expect(await keep(all, { cpuunits: 50 }, [{ numa: 1, cpu: 'host' }], 'lxc')).toEqual({ cpuunits: 50 + '' })
  })

  it('keeps the model when the older one is outside the allowed set, as an edit would be refused', async () => {
    const policy = models('selected', ['x86-64-v2-AES', 'x86-64-v3'])
    expect(await keep(policy, { cpu: 'x86-64-v2-AES' }, [{ cpu: 'host' }])).toEqual({ cpu: 'x86-64-v2-AES' })
    expect(await keep(policy, { cpu: 'x86-64-v2-AES' }, [{}])).toEqual({ cpu: 'x86-64-v2-AES' })
    expect(await keep(policy, { cpu: 'x86-64-v2-AES' }, [{ cpu: 'x86-64-v3' }])).toBeNull()
    expect(h.pve).not.toHaveBeenCalled()
  })

  it('keeps the CPU line when the older one brings flags back', async () => {
    expect(await keep(locked, { cpu: 'host' }, [{ cpu: 'host,flags=+aes' }])).toEqual({ cpu: 'host' })
    expect(await keep(locked, {}, [{ cpu: 'kvm64,flags=+aes' }])).toEqual({ cpu: null })
  })

  it('reads the custom models of the cluster, and keeps the current one when it cannot', async () => {
    h.pve.mockResolvedValue([{ name: 'gold', custom: 1 }])
    expect(await keep(models('custom'), { cpu: 'custom-silver' }, [{ cpu: 'custom-gold' }])).toBeNull()
    expect(h.pve).toHaveBeenCalledWith({}, '/nodes/pve1/capabilities/qemu/cpu')
    h.pve.mockRejectedValue(new Error('timeout'))
    expect(await keep(models('custom'), { cpu: 'custom-silver' }, [{ cpu: 'custom-gold' }])).toEqual({ cpu: 'custom-silver' })
  })
})

describe('keepGuestCpu', () => {
  const target = { conn: {} as any, connectionId: 'c1', vmid: 101, taskNode: 'pve1', configPath: '/nodes/pve1/qemu/101/config' }
  const written = () => h.pve.mock.calls.filter(c => c[2]?.method === 'PUT').map(c => Object.fromEntries(new URLSearchParams(c[2].body)))
  const shows = (config: Config) => h.pve.mockImplementation(async (_c, _p, o) => (o ? null : config))
  const run = async (kept: KeptCpu | null) => {
    await keepGuestCpu(kept, target, async () => 'UPID:1')
    for (const cb of h.after) await cb()
  }

  it('writes back what the task changed, once it ended', async () => {
    shows({ cpuunits: 5000, digest: 'd1' })
    await run({ cpulimit: '1', cpuunits: null })
    expect(h.wait).toHaveBeenCalledWith({}, 'pve1', 'UPID:1', expect.anything())
    expect(written()).toEqual([{ cpulimit: '1', delete: 'cpuunits', digest: 'd1' }])
  })

  it('writes nothing when the guest already has them, nor when there is nothing to keep', async () => {
    shows({ cpulimit: '1' })
    await run({ cpulimit: '1', cpuunits: null })
    await run(null)
    expect(written()).toEqual([])
  })

  it('a second operation meanwhile goes by the values kept, not by those the guest shows', async () => {
    await keepGuestCpu({ cpulimit: '1' }, target, async () => 'UPID:1')
    expect(cpuHeld('c1', '101')).toBe(true)
    expect(cpuBusy().status).toBe(409)
    expect(await keep(locked, {}, [{}])).toEqual({ cpulimit: '1' })
    shows({ cpulimit: '1' })
    await h.after[0]()
    expect(cpuHeld('c1', 101)).toBe(false)
  })

  it('goes by the values held when the guest was read, though they are back since', async () => {
    shows({ cpulimit: '1' })
    await keepGuestCpu({ cpulimit: '1' }, target, async () => 'UPID:1')
    const held = cpuHold('c1', 101)
    await h.after[0]()
    expect(await cpuToKeep({ conn: {} as any, connectionId: 'c1', node: 'pve1', type: 'qemu', vmid: 101, policy: locked, now: {}, sources: [{}], held })).toEqual({ cpulimit: '1' })
  })

  it('follows the guest to the node it moved to meanwhile', async () => {
    vi.useFakeTimers()
    try {
      h.pve.mockImplementation(async (_c, path: string, o) => {
        if (path.startsWith('/cluster/')) return [{ type: 'lxc', vmid: 101, node: 'pve3' }, { type: 'qemu', vmid: 101, node: 'pve2' }]
        if (path.includes('/pve1/')) throw new Error("Configuration file 'nodes/pve1/qemu-server/101.conf' does not exist")
        return o ? null : {}
      })
      await keepGuestCpu({ cpulimit: '1' }, target, async () => 'UPID:1')
      const done = h.after[0]()
      await vi.advanceTimersByTimeAsync(2_000)
      await done
      expect(h.pve.mock.calls.filter(c => c[2]?.method === 'PUT').map(c => c[1])).toEqual(['/nodes/pve2/qemu/101/config'])
      expect(cpuHeld('c1', 101)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('cpuRestoreParams', () => {
  it('gives the values to the restore itself, neutral for the ones to take off', () => {
    expect(cpuRestoreParams({ cpulimit: '1', cpuunits: '50', cpu: 'x86-64-v2-AES', numa: null })).toEqual({ cpulimit: '1', cpuunits: '50', cpu: 'x86-64-v2-AES', numa: '0' })
    expect(cpuRestoreParams({ cpulimit: null, cpu: null })).toEqual({ cpulimit: '0', cpu: 'kvm64' })
  })

  it('leaves the units to the write after the task: their default depends on the host', () => {
    expect(cpuRestoreParams({ cpuunits: null })).toEqual({})
    expect(cpuRestoreParams(null)).toEqual({})
  })
})

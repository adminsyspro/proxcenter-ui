import { beforeEach, describe, expect, it, vi } from 'vitest'

const pveFetchMock = vi.fn<(...args: any[]) => Promise<any>>()
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: any[]) => pveFetchMock(...a) }))

import {
  comparableNics,
  limitGuestNics,
  limitWrittenNics,
  nativeVlanChanges,
  outOfScopeChanges,
  readBridgeFacts,
  unknownBridgeOf,
  type BridgeFacts,
} from './nativeVlan'
import type { AllowedNetwork } from './vnets'

const conn = { baseUrl: 'https://pve.test' } as any
const networks = new Map<string, AllowedNetwork>([
  ['vnetacme', { kind: 'vnet', vlanRanges: [] }],
  ['vmbr0', { kind: 'shared', vlanRanges: [{ start: 100, end: 199 }] }],
  ['vmbr1', { kind: 'shared', vlanRanges: [] }],
])
const facts: BridgeFacts = { vlanAware: new Set(['vmbr0']), known: new Set(['vmbr0', 'vmbr1']) }

beforeEach(() => {
  pveFetchMock.mockReset().mockImplementation(async (_c: any, path: string) => {
    if (path === '/nodes/pve1/network') {
      return [
        { iface: 'vmbr0', type: 'bridge', bridge_vlan_aware: 1 },
        { iface: 'vmbr1', type: 'bridge' },
        { iface: 'vmbr2', type: 'OVSBridge' },
        { iface: 'eno1', type: 'eth' },
      ]
    }
    if (path === '/cluster/sdn/vnets') return [{ vnet: 'vwan', vlanaware: 1 }, { vnet: 'vplain' }]
    throw new Error(`unexpected ${path}`)
  })
})

describe('nativeVlanChanges', () => {
  it('limits a NIC without tag on a VLAN-aware shared bridge to the native VLAN', () => {
    expect(nativeVlanChanges({ net0: 'virtio=AA:BB:CC:DD:EE:FF,bridge=vmbr0,firewall=1' }, networks, facts))
      .toEqual({ net0: 'virtio=AA:BB:CC:DD:EE:FF,bridge=vmbr0,firewall=1,tag=1' })
  })

  it('replaces an empty tag instead of adding a second key', () => {
    expect(nativeVlanChanges({ net0: 'virtio,bridge=vmbr0,tag=,firewall=1' }, networks, facts))
      .toEqual({ net0: 'virtio,bridge=vmbr0,firewall=1,tag=1' })
  })

  it('leaves tagged and trunked NICs, VNets, other keys and bridges that are not VLAN-aware as they are', () => {
    expect(nativeVlanChanges({
      net0: 'virtio,bridge=vmbr0,tag=150',
      net1: 'virtio,bridge=vmbr0,trunks=150',
      net2: 'virtio,bridge=vnetacme',
      net3: 'virtio,bridge=vmbr1',
      net4: 'virtio,bridge=vmbr42',
      name: 'bridge=vmbr0',
    }, networks, facts)).toEqual({})
  })
})

describe('outOfScopeChanges', () => {
  it('disconnects a NIC the vDC does not allow, once', () => {
    expect(outOfScopeChanges({
      net0: 'virtio,bridge=vmbr42,link_down=0',
      net1: 'virtio,bridge=vmbr0,tag=250',
      net2: 'virtio,bridge=vmbr0,tag=150',
      net3: 'virtio,bridge=vmbr42,link_down=1',
    }, networks)).toEqual({
      net0: 'virtio,bridge=vmbr42,link_down=1',
      net1: 'virtio,bridge=vmbr0,tag=250,link_down=1',
    })
  })
})

describe('comparableNics', () => {
  it('reads the native VLAN the same with and without its tag, on a VLAN-aware shared bridge only', () => {
    expect(comparableNics({
      net0: 'virtio,bridge=vmbr0,tag=1',
      net1: 'virtio,bridge=vmbr1,tag=1',
      net2: 'virtio,bridge=vmbr0,tag=150',
      cores: 2,
    }, networks, facts)).toEqual({
      net0: 'virtio,bridge=vmbr0',
      net1: 'virtio,bridge=vmbr1,tag=1',
      net2: 'virtio,bridge=vmbr0,tag=150',
      cores: 2,
    })
  })
})

describe('unknownBridgeOf', () => {
  it('names the shared bridge the node does not report, for a NIC without tag', () => {
    expect(unknownBridgeOf({ net0: 'virtio,bridge=vmbr0' }, networks, facts)).toBeNull()
    expect(unknownBridgeOf({ net0: 'virtio,bridge=vmbr0' }, networks, { vlanAware: new Set(), known: new Set() })).toBe('vmbr0')
    expect(unknownBridgeOf({ net0: 'virtio,bridge=vmbr0,tag=150' }, networks, { vlanAware: new Set(), known: new Set() })).toBeNull()
  })
})

describe('limitWrittenNics', () => {
  it('limits the NICs in place, or names the bridge that cannot be judged and changes nothing', () => {
    const body: Record<string, unknown> = { net0: 'virtio,bridge=vmbr0', cores: 2 }
    expect(limitWrittenNics(body, networks, { vlanAware: new Set(), known: new Set() })).toContain('"vmbr0"')
    expect(body.net0).toBe('virtio,bridge=vmbr0')
    expect(limitWrittenNics(body, networks, facts)).toBeNull()
    expect(body).toEqual({ net0: 'virtio,bridge=vmbr0,tag=1', cores: 2 })
  })
})

describe('readBridgeFacts', () => {
  it('asks Proxmox nothing when no NIC sits untagged on a shared bridge', async () => {
    await readBridgeFacts(conn, 'pve1', [{ net0: 'virtio,bridge=vnetacme', net1: 'virtio,bridge=vmbr0,tag=150' }], networks)
    await readBridgeFacts(conn, 'pve1', [{ net0: 'virtio,bridge=vmbr0' }], null)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('reads the node once, and knows which bridges are VLAN-aware (an OVS bridge is not)', async () => {
    const got = await readBridgeFacts(conn, 'pve1', [{ net0: 'virtio,bridge=vmbr0', net1: 'virtio,bridge=vmbr1' }], networks)
    expect([...got.vlanAware]).toEqual(['vmbr0'])
    expect([...got.known]).toEqual(['vmbr0', 'vmbr1', 'vmbr2'])
    expect(pveFetchMock).toHaveBeenCalledTimes(1)
  })

  it('reads the VNets only for a shared network the node does not list as a bridge', async () => {
    const shared = new Map<string, AllowedNetwork>([['vwan', { kind: 'shared', vlanRanges: [] }]])
    const got = await readBridgeFacts(conn, 'pve1', [{ net0: 'virtio,bridge=vwan' }], shared)
    expect(got.vlanAware.has('vwan')).toBe(true)
    expect(got.known.has('vplain')).toBe(true)
  })

  it('lets a failed read through: the caller must not write the NIC', async () => {
    pveFetchMock.mockRejectedValue(new Error('timeout'))
    await expect(readBridgeFacts(conn, 'pve1', [{ net0: 'virtio,bridge=vmbr0' }], networks)).rejects.toThrow('timeout')
  })
})

describe('limitGuestNics', () => {
  const path = '/nodes/pve1/qemu/101/config'
  const withConfig = (config: Record<string, unknown>) => {
    const base = pveFetchMock.getMockImplementation()!
    pveFetchMock.mockImplementation(async (c: any, p: string, o?: any) => {
      if (p === path) return o?.method === 'PUT' ? null : config
      return base(c, p, o)
    })
  }
  const written = () => {
    const put = pveFetchMock.mock.calls.find(c => c[2]?.method === 'PUT')
    return put ? Object.fromEntries(new URLSearchParams(put[2].body)) : null
  }

  it('writes the guest NICs that must change, bound to the digest read', async () => {
    withConfig({ digest: 'd1', net0: 'virtio,bridge=vmbr0', net1: 'virtio,bridge=vmbr42', net2: 'virtio,bridge=vnetacme' })
    await limitGuestNics({ conn, node: 'pve1', configPath: path, networks, logTag: '[t]' })
    expect(written()).toEqual({ digest: 'd1', net0: 'virtio,bridge=vmbr0,tag=1', net1: 'virtio,bridge=vmbr42,link_down=1' })
  })

  it('leaves a NIC outside the vDC connected when told to only limit', async () => {
    withConfig({ net0: 'virtio,bridge=vmbr0', net1: 'virtio,bridge=vmbr42' })
    await limitGuestNics({ conn, node: 'pve1', configPath: path, networks, logTag: '[t]', disconnect: false })
    expect(written()).toEqual({ net0: 'virtio,bridge=vmbr0,tag=1' })
  })

  it('writes nothing when every NIC is as it must be', async () => {
    withConfig({ net0: 'virtio,bridge=vmbr0,tag=1' })
    await limitGuestNics({ conn, node: 'pve1', configPath: path, networks, logTag: '[t]' })
    expect(written()).toBeNull()
  })

  it('returns the failure and logs it, never throws', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    pveFetchMock.mockRejectedValue(new Error('pve down\nx'))
    await expect(limitGuestNics({ conn, node: 'pve1', configPath: path, networks, logTag: '[t]' })).resolves.toBe('pve down x')
    expect(error).toHaveBeenCalledWith('[t] shared bridge NICs not limited: pve down x')
    error.mockRestore()
  })

  it.each([
    'PVE 500: detected modified configuration - file changed by other user? Try again.',
    'PVE 500: checksum mismatch (file changed by other user?)',
  ])('reads again when the config changed meanwhile, so a concurrent edit cannot keep a NIC open (%s)', async conflict => {
    withConfig({ digest: 'd1', net0: 'virtio,bridge=vmbr0' })
    const answer = pveFetchMock.getMockImplementation()!
    let conflicts = 1
    pveFetchMock.mockImplementation(async (c: any, p: string, o?: any) => {
      if (o?.method === 'PUT' && conflicts-- > 0) throw new Error(conflict)
      return answer(c, p, o)
    })
    await expect(limitGuestNics({ conn, node: 'pve1', configPath: path, networks, logTag: '[t]' })).resolves.toBeUndefined()
    expect(pveFetchMock.mock.calls.filter(c => c[2]?.method === 'PUT')).toHaveLength(2)
  })

  it.each(['clone', 'create', 'rollback'])('does not vouch for a config Proxmox is still writing (%s)', async lock => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    withConfig({ lock, net0: 'virtio,bridge=vmbr0,tag=1' })
    await expect(limitGuestNics({ conn, node: 'pve1', configPath: path, networks, logTag: '[t]' })).resolves.toMatch(lock)
    error.mockRestore()
  })
})

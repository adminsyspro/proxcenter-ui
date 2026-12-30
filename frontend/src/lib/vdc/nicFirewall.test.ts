import { describe, expect, it, vi } from 'vitest'

const { pveFetchMock } = vi.hoisted(() => ({ pveFetchMock: vi.fn() }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: pveFetchMock }))

import { NicFirewallLockedError, filterRestoredNics, nicFirewallDrift, nicFirewallOn, pinVdcNicFirewall, withNicFirewall } from './nicFirewall'

describe('nicFirewallOn', () => {
  it('reads the firewall flag of a qemu and an lxc NIC', () => {
    expect(nicFirewallOn('virtio=BC:24:11:05:71:AA,bridge=vmbr0,firewall=1')).toBe(true)
    expect(nicFirewallOn('name=eth0,bridge=vmbr0,firewall=1,hwaddr=BC:24:11:00:00:01')).toBe(true)
  })

  it('treats a missing or zero flag as off, as PVE does', () => {
    expect(nicFirewallOn('virtio=BC:24:11:05:71:AA,bridge=vmbr0')).toBe(false)
    expect(nicFirewallOn('virtio,bridge=vmbr0,firewall=0')).toBe(false)
    expect(nicFirewallOn(undefined)).toBe(false)
  })
})

describe('withNicFirewall', () => {
  it('sets the flag without touching the other properties', () => {
    expect(withNicFirewall('virtio=BC:24:11:05:71:AA,bridge=vmbr0,tag=10', true))
      .toBe('virtio=BC:24:11:05:71:AA,bridge=vmbr0,tag=10,firewall=1')
  })

  it('replaces an existing flag in place', () => {
    expect(withNicFirewall('virtio,bridge=vmbr0,firewall=0,tag=10', true)).toBe('virtio,bridge=vmbr0,firewall=1,tag=10')
    expect(withNicFirewall('virtio,bridge=vmbr0,firewall=1,tag=10', false)).toBe('virtio,bridge=vmbr0,tag=10')
  })

  it('collapses a duplicated flag', () => {
    expect(withNicFirewall('virtio,firewall=0,bridge=vmbr0,firewall=0', true)).toBe('virtio,firewall=1,bridge=vmbr0')
  })
})

describe('pinVdcNicFirewall', () => {
  const current = {
    net0: 'virtio=BC:24:11:05:71:AA,bridge=vmbr0,firewall=1',
    net1: 'virtio=BC:24:11:05:71:AB,bridge=vmbr1',
  }

  it('keeps the provider flag when the tenant tries to switch it off', () => {
    const body: Record<string, unknown> = { net0: 'virtio=BC:24:11:05:71:AA,bridge=vmbr0' }
    pinVdcNicFirewall(body, current)
    expect(body.net0).toBe('virtio=BC:24:11:05:71:AA,bridge=vmbr0,firewall=1')
  })

  it('keeps the provider flag when the tenant tries to switch it on', () => {
    const body: Record<string, unknown> = { net1: 'virtio=BC:24:11:05:71:AB,bridge=vmbr1,firewall=1' }
    pinVdcNicFirewall(body, current)
    expect(body.net1).toBe('virtio=BC:24:11:05:71:AB,bridge=vmbr1')
  })

  it('turns the firewall on for a NIC the tenant adds', () => {
    const body: Record<string, unknown> = { net2: 'virtio,bridge=vmbr0,firewall=0', cores: 2 }
    pinVdcNicFirewall(body, current)
    expect(body.net2).toBe('virtio,bridge=vmbr0,firewall=1')
    expect(body.cores).toBe(2)
  })

  it('turns the firewall on for every NIC of a guest being created', () => {
    const body: Record<string, unknown> = { net0: 'virtio,bridge=vmbr0', net1: 'name=eth1,bridge=vmbr0,firewall=0' }
    pinVdcNicFirewall(body, {})
    expect(body).toEqual({ net0: 'virtio,bridge=vmbr0,firewall=1', net1: 'name=eth1,bridge=vmbr0,firewall=1' })
  })

  it('lets a revert through when it leaves the flag as it is', () => {
    const body: Record<string, unknown> = { revert: 'net0' }
    expect(() => pinVdcNicFirewall(body, current, { net0: 'virtio=BC:24:11:05:71:AA,bridge=vmbr1,firewall=1' })).not.toThrow()
  })

  it('refuses a revert that would change the flag', () => {
    const body: Record<string, unknown> = { revert: 'net1, net0' }
    expect(() => pinVdcNicFirewall(body, current, { net0: 'virtio=BC:24:11:05:71:AA,bridge=vmbr0' }))
      .toThrow(NicFirewallLockedError)
  })

  it('refuses a NIC revert when the running configuration is unknown', () => {
    expect(() => pinVdcNicFirewall({ revert: 'net0' }, current)).toThrow(NicFirewallLockedError)
  })

  it('ignores a revert of other keys', () => {
    expect(() => pinVdcNicFirewall({ revert: 'cores,memory' }, current)).not.toThrow()
  })
})

describe('nicFirewallDrift', () => {
  const current = { net0: 'virtio,bridge=vmbr0,firewall=1', net1: 'virtio,bridge=vmbr1' }

  it('is empty when every NIC carries the flag it has now', () => {
    expect(nicFirewallDrift({ net0: 'virtio,bridge=vmbr9,firewall=1', net1: 'virtio,bridge=vmbr1', cores: 2 }, current)).toEqual({})
  })

  it('names the NICs whose flag would move, rewritten with the current one', () => {
    expect(nicFirewallDrift({ net0: 'virtio,bridge=vmbr0', net1: 'virtio,bridge=vmbr1,firewall=1' }, current))
      .toEqual({ net0: 'virtio,bridge=vmbr0,firewall=1', net1: 'virtio,bridge=vmbr1' })
  })

  it('wants a NIC the current configuration lacks filtered', () => {
    expect(nicFirewallDrift({ net2: 'virtio,bridge=vmbr0' }, current)).toEqual({ net2: 'virtio,bridge=vmbr0,firewall=1' })
  })
})

describe('filterRestoredNics', () => {
  const conn = { baseUrl: 'https://pve', apiToken: 't' } as never

  it('turns the firewall on for every unfiltered NIC of the restored guest', async () => {
    pveFetchMock.mockReset().mockResolvedValueOnce({ net0: 'virtio,bridge=vmbr0', net1: 'virtio,bridge=vmbr0,firewall=1' }).mockResolvedValueOnce(null)
    await filterRestoredNics(conn, '/nodes/pve1/qemu/101/config', '[t]')

    expect(pveFetchMock).toHaveBeenCalledTimes(2)
    const [, path, init] = pveFetchMock.mock.calls[1]
    expect(path).toBe('/nodes/pve1/qemu/101/config')
    expect(init.method).toBe('PUT')
    expect(Object.fromEntries(new URLSearchParams(init.body))).toEqual({ net0: 'virtio,bridge=vmbr0,firewall=1' })
  })

  it('writes nothing when every NIC is already filtered', async () => {
    pveFetchMock.mockReset().mockResolvedValueOnce({ net0: 'name=eth0,bridge=vmbr0,firewall=1' })
    await filterRestoredNics(conn, '/nodes/pve1/lxc/102/config', '[t]')
    expect(pveFetchMock).toHaveBeenCalledTimes(1)
  })

  it('logs a failure instead of throwing', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    pveFetchMock.mockReset().mockRejectedValueOnce(new Error('down\nnext'))
    await expect(filterRestoredNics(conn, '/nodes/pve1/qemu/101/config', '[t]')).resolves.toBeUndefined()
    expect(err).toHaveBeenCalledWith('[t] NIC firewall not restored: down next')
    err.mockRestore()
  })
})

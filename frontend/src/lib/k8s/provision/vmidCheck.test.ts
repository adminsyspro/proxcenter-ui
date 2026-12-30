import { beforeEach, describe, expect, it, vi } from 'vitest'

const { connMock, pveMock } = vi.hoisted(() => ({ connMock: vi.fn(), pveMock: vi.fn() }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: (...a: unknown[]) => connMock(...a) }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: unknown[]) => pveMock(...a) }))

import { takenVmids } from './vmidCheck'

beforeEach(() => {
  connMock.mockReset().mockResolvedValue({ id: 'c1' })
  pveMock.mockReset().mockResolvedValue([
    { vmid: 128, node: 'pve3', type: 'qemu' },
    { vmid: 129, node: 'pve1', type: 'qemu' },
    { vmid: 300, node: 'pve2', type: 'lxc' },
  ])
})

describe('takenVmids', () => {
  // Another user of the cluster may take a VMID between the proposal and the
  // launch: OpenTofu then fails half way, on a VM that is not its own.
  it('names the VMIDs a guest of the cluster already holds, VM or container, in one read', async () => {
    expect(await takenVmids('c1', [129, 133, 300])).toEqual([129, 300])
    expect(pveMock).toHaveBeenCalledTimes(1)
    expect(pveMock).toHaveBeenCalledWith({ id: 'c1' }, '/cluster/resources?type=vm')
  })

  it('reads nothing for no VMID', async () => {
    expect(await takenVmids('c1', [])).toEqual([])
    expect(pveMock).not.toHaveBeenCalled()
  })

  it('gives null when Proxmox cannot be read, so the caller does not refuse on a guess', async () => {
    pveMock.mockRejectedValue(new Error('timeout'))
    expect(await takenVmids('c1', [129])).toBeNull()
  })
})

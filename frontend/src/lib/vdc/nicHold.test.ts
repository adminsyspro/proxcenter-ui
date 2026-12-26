import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ limitGuestNics: vi.fn(), getAllowedNetworksForTenant: vi.fn(), getCurrentTenantId: vi.fn() }))
vi.mock('./nativeVlan', () => ({ limitGuestNics: h.limitGuestNics }))
vi.mock('./vnets', () => ({ getAllowedNetworksForTenant: h.getAllowedNetworksForTenant }))
vi.mock('@/lib/tenant', () => ({ getCurrentTenantId: h.getCurrentTenantId }))

import { holdGuestNics, nicsHeld, nicsSettled, resetNicHolds, runRefusal } from './nicHold'

const conn = { id: 'conn-1' } as any
const networks = new Map([['vmbr0', { kind: 'shared', vlanRanges: [] }]])
const start = () => runRefusal({ conn, connectionId: 'c1', type: 'qemu', node: 'pve1', vmid: '101' })

beforeEach(() => {
  resetNicHolds()
  vi.clearAllMocks()
  h.getCurrentTenantId.mockResolvedValue('acme')
  h.getAllowedNetworksForTenant.mockResolvedValue(networks)
  h.limitGuestNics.mockResolvedValue(undefined)
})

describe('a guest whose NICs are being written by Proxmox', () => {
  it('does not run until they are corrected', async () => {
    const done = holdGuestNics('c1', 101)
    expect(await start()).toMatch(/still being set up/)
    expect(h.limitGuestNics).not.toHaveBeenCalled()
    done()
    expect(await start()).toBeNull()
    expect(nicsHeld('c1', '101')).toBeNull()
  })

  it('stays held by the first operation when a second one ends before it', async () => {
    const first = holdGuestNics('c1', 101)
    const second = holdGuestNics('c1', '101')
    second()
    expect(await start()).toMatch(/still being set up/)
    first()
    expect(await start()).toBeNull()
  })

  it('is corrected on its next start after a failed correction, and stays off as long as that fails', async () => {
    holdGuestNics('c1', 101)('VM is locked (backup)')
    h.limitGuestNics.mockResolvedValueOnce('VM is locked (backup)')
    expect(await start()).toMatch(/could not be limited/)

    expect(await start()).toBeNull()
    expect(h.limitGuestNics).toHaveBeenLastCalledWith(expect.objectContaining({ conn, node: 'pve1', networks, configPath: '/nodes/pve1/qemu/101/config' }))
    expect(await start()).toBeNull()
    expect(h.limitGuestNics).toHaveBeenCalledTimes(2)
  })

  it('stays held when another operation begins during that correction', async () => {
    holdGuestNics('c1', 101)('locked')
    h.limitGuestNics.mockImplementationOnce(async () => { holdGuestNics('c1', 101) })
    expect(await start()).toMatch(/still being set up/)
  })

  it('lets the provider start it: no vDC limits its own guests', async () => {
    holdGuestNics('c1', 101)('locked')
    h.getAllowedNetworksForTenant.mockResolvedValue(null)
    expect(await start()).toBeNull()
    expect(h.limitGuestNics).not.toHaveBeenCalled()
    expect(nicsHeld('c1', 101)).toBe('failed')
  })

  it('is freed by a correction that ends well after the request gave up on it', () => {
    const done = holdGuestNics('c1', 101)
    done('request interrupted')
    expect(nicsHeld('c1', 101)).toBe('failed')
    done()
    expect(nicsHeld('c1', 101)).toBeNull()
  })

  it('tells who waits for it when every operation is over', async () => {
    const first = holdGuestNics('c1', 101)
    const second = holdGuestNics('c1', 101)
    let settled = false
    const waiting = nicsSettled('c1', 101).then(() => { settled = true })
    first()
    await Promise.resolve()
    expect(settled).toBe(false)
    second('locked')
    await waiting
    expect(nicsHeld('c1', 101)).toBe('failed')
  })
})

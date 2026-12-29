/**
 * roadmap#285: the system of a pool's desktops, read once from the template's
 * PVE `ostype` and cached, so "My desktops" shows the right logo without a
 * call per page view.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const pveFetch = vi.hoisted(() => vi.fn<(...a: any[]) => Promise<any>>())
vi.mock('@/lib/proxmox/client', () => ({ pveFetch }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: async (id: string) => ({ id }) }))

import { clearTemplateOsCache, osFromPveType, TEMPLATE_OS_FAILURE_TTL_MS, templateOs } from './templateOs'

const pool = { id: 'p1', tenantId: 't1', connectionId: 'c1', templateVmid: 28610, templateNode: 'pve1' } as any

beforeEach(() => { pveFetch.mockReset(); clearTemplateOsCache() })

describe('osFromPveType', () => {
  it.each([
    ['win11', { type: 'windows', name: 'Windows' }],
    ['win10', { type: 'windows', name: 'Windows' }],
    // Windows XP and 2003, Vista and 2008: the types of Proxmox that do not start as the others.
    ['w2k3', { type: 'windows', name: 'Windows' }],
    ['w2k8', { type: 'windows', name: 'Windows' }],
    ['l26', { type: 'linux', name: 'Linux' }],
    ['other', { type: 'other', name: null }],
    [undefined, { type: 'other', name: null }],
  ])('%s', (ostype, os) => expect(osFromPveType(ostype as any)).toEqual(os))
})

describe('templateOs', () => {
  it('reads the template config once, then serves the cache', async () => {
    pveFetch.mockResolvedValue({ ostype: 'win11' })
    expect(await templateOs(pool)).toEqual({ type: 'windows', name: 'Windows' })
    expect(await templateOs(pool)).toEqual({ type: 'windows', name: 'Windows' })
    expect(pveFetch).toHaveBeenCalledTimes(1)
    expect(pveFetch.mock.calls[0][1]).toBe('/nodes/pve1/qemu/28610/config')
  })

  it('answers other when the template cannot be read, without failing the page', async () => {
    pveFetch.mockRejectedValue(new Error('down'))
    expect(await templateOs(pool)).toEqual({ type: 'other', name: null })
  })

  it('remembers a failure for a short while only', async () => {
    vi.useFakeTimers()
    try {
      pveFetch.mockRejectedValueOnce(new Error('down')).mockResolvedValue({ ostype: 'win11' })
      expect(await templateOs(pool)).toEqual({ type: 'other', name: null })
      expect(await templateOs(pool)).toEqual({ type: 'other', name: null })
      expect(pveFetch).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(TEMPLATE_OS_FAILURE_TTL_MS)
      expect((await templateOs(pool)).type).toBe('windows')
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads again at once for a caller that decides on the answer', async () => {
    pveFetch.mockRejectedValueOnce(new Error('down')).mockResolvedValue({ ostype: 'win11' })
    await templateOs(pool)
    expect((await templateOs(pool, { retryFailed: true })).type).toBe('windows')
    expect((await templateOs(pool)).type).toBe('windows')
    expect(pveFetch).toHaveBeenCalledTimes(2)
  })

  it('never lets a late failure replace a system read meanwhile', async () => {
    let fail!: (e: Error) => void
    pveFetch.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject })).mockResolvedValue({ ostype: 'win11' })
    const slow = templateOs(pool)
    await vi.waitFor(() => expect(pveFetch).toHaveBeenCalledTimes(1))
    await templateOs(pool)
    fail(new Error('timeout'))
    await slow
    expect((await templateOs(pool)).type).toBe('windows')
  })
})

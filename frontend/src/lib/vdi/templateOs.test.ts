/**
 * roadmap#285: the system of a pool's desktops, read once from the template's
 * PVE `ostype` and cached, so "My desktops" shows the right logo without a
 * call per page view.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const pveFetch = vi.hoisted(() => vi.fn<(...a: any[]) => Promise<any>>())
vi.mock('@/lib/proxmox/client', () => ({ pveFetch }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: async (id: string) => ({ id }) }))

import { clearTemplateOsCache, osFromPveType, templateOs } from './templateOs'

const pool = { id: 'p1', tenantId: 't1', connectionId: 'c1', templateVmid: 28610, templateNode: 'pve1' } as any

beforeEach(() => { pveFetch.mockReset(); clearTemplateOsCache() })

describe('osFromPveType', () => {
  it.each([
    ['win11', { type: 'windows', name: 'Windows' }],
    ['win10', { type: 'windows', name: 'Windows' }],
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
})

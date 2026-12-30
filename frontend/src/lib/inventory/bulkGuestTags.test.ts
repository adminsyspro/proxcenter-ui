import { afterEach, describe, expect, it, vi } from 'vitest'

import type { TagAccess } from '@/lib/proxmox/tagAccessClient'
import { addableTags, removableTags, runBulkGuestTags, type BulkTagsGuest } from './bulkGuestTags'

const guest = (vmid: number, tags: string[] = [], connId = 'c1', node = 'pve/1'): BulkTagsGuest => ({ connId, node, type: 'qemu', vmid, tags })
const access = (over: Partial<TagAccess> = {}): TagAccess => ({
  userAllow: 'free', privileged: false, freeform: true, allowedTags: ['web', 'db'], lockedTags: [], ...over,
})

describe('runBulkGuestTags (#1630)', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('sends each guest the tags to add and to remove, never the list it shows', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ success: true, tags: ['db', 'web'] }), { status: 200 }))
    vi.stubGlobal('fetch', fetchImpl)
    const written = vi.fn()
    const guests = [guest(101, ['old', 'web']), guest(102, [], 'c 2')]
    const outcome = await runBulkGuestTags(guests, { add: ['db'], remove: ['old'] }, { onTags: written })

    expect(outcome).toMatchObject({ success: 2, errors: 0 })
    expect(fetchImpl.mock.calls.map(c => c[0])).toEqual(['/api/v1/connections/c1/guests/qemu/pve%2F1/101/config', '/api/v1/connections/c%202/guests/qemu/pve%2F1/102/config'])
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init?.method).toBe('PUT')
      expect(JSON.parse(String(init?.body))).toEqual({ tags: 'db', baseTags: 'old' })
    }
    expect(written.mock.calls).toEqual([[guests[0], ['db', 'web']], [guests[1], ['db', 'web']]])
  })

  it('carries on past a refused guest and reports its reason', async () => {
    const fetchImpl = vi.fn(async (url: string) => url.includes('/101/')
      ? new Response(JSON.stringify({ error: 'tag denied' }), { status: 403 })
      : new Response(JSON.stringify({ success: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchImpl)
    const written = vi.fn()
    const updates: Array<[number, string]> = []
    const outcome = await runBulkGuestTags([guest(101), guest(102)], { add: ['db'], remove: [] }, {
      onTags: written, onUpdate: (i, r) => updates.push([i, r.status]),
    })

    expect(outcome).toMatchObject({ success: 1, errors: 1, firstError: 'tag denied' })
    expect(updates).toContainEqual([0, 'failed'])
    expect(updates).toContainEqual([1, 'completed'])
    // An answer without the list tells nothing to show.
    expect(written).not.toHaveBeenCalled()
  })

  it('spells the added tags the way each cluster writes them', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchImpl)
    await runBulkGuestTags([guest(1), guest(2, [], 'c2')], { add: ['Prod', 'prod'], remove: ['Old'] }, {
      access: { c1: access({ caseSensitive: true }), c2: access({ caseSensitive: false }) },
    })
    expect(fetchImpl.mock.calls.map(c => JSON.parse(String(c[1]?.body)))).toEqual([
      { tags: 'Prod;prod', baseTags: 'Old' }, { tags: 'prod', baseTags: 'Old' },
    ])
  })

  it('follows a write Proxmox is still applying, and shows no tag when it fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('/tasks/')
      ? new Response(JSON.stringify({ status: 'stopped', exitstatus: 'boom' }), { status: 200 })
      : new Response(JSON.stringify({ pending: true, upid: 'UPID:x', node: 'pve1', tags: ['db'] }), { status: 202 })))
    const written = vi.fn()
    const outcome = await runBulkGuestTags([guest(1)], { add: ['db'], remove: [] }, { onTags: written })
    expect(outcome).toMatchObject({ success: 0, errors: 1 })
    expect(written).not.toHaveBeenCalled()
  })

  it('keeps few writes in flight and stops on demand', async () => {
    let inFlight = 0
    let peak = 0
    const fetchImpl = vi.fn(async () => {
      peak = Math.max(peak, ++inFlight)
      await new Promise(r => setTimeout(r, 1))
      inFlight--
      return new Response('{}', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchImpl)
    const guests = Array.from({ length: 12 }, (_, i) => guest(100 + i, [], 'c1', `n${i}`))
    await runBulkGuestTags(guests, { add: ['db'], remove: [] })
    expect(peak).toBe(4)

    const stopped = await runBulkGuestTags(guests, { add: ['db'], remove: [] }, {
      shouldContinue: () => fetchImpl.mock.calls.length < 16,
    })
    expect(stopped.cancelled).toBeGreaterThan(0)
  })
})

describe('the tags a selection offers', () => {
  it('offers to add what every cluster of the selection allows', () => {
    const byConn = {
      c1: access({ allowedTags: ['web', 'db'] }),
      c2: access({ freeform: false, userAllow: 'list', allowedTags: ['db', 'dr'] }),
    }
    expect(addableTags(['c1', 'c2'], byConn)).toEqual(['db', 'dr'])
    expect(addableTags(['c1'], byConn)).toEqual(['db', 'web'])
    // Not answered yet: nothing known to offer.
    expect(addableTags(['c3'], byConn)).toEqual([])
  })

  it('offers to remove the tags of the selection, counted, but the locked ones', () => {
    const guests = [guest(1, ['web', 'prod']), guest(2, ['web']), guest(3, ['old'], 'c2')]
    expect(removableTags(guests, { c1: access({ lockedTags: ['prod'] }) })).toEqual([{ tag: 'old', count: 1 }, { tag: 'web', count: 2 }])
  })

  it('does not offer a tag one of the clusters locks', () => {
    const guests = [guest(1, ['prod']), guest(2, ['prod'], 'c2')]
    expect(removableTags(guests, { c1: access(), c2: access({ lockedTags: ['prod'] }) })).toEqual([])
  })
})

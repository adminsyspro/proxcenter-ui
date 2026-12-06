import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { _resetPreviewBudget, acquirePreviewSlot } from './previewBudget'

describe('acquirePreviewSlot', () => {
  beforeEach(() => {
    _resetPreviewBudget()
    delete process.env.VDI_PREVIEW_NODE_INTERVAL_MS
  })
  afterEach(() => {
    delete process.env.VDI_PREVIEW_NODE_INTERVAL_MS
  })

  it('lets one capture run per node: a simultaneous second request is busy', () => {
    const a = acquirePreviewSlot('c1', 'pve1', 1000)
    const b = acquirePreviewSlot('c1', 'pve1', 1000)
    expect(a.ok).toBe(true)
    expect(b).toEqual({ ok: false, retryAfterS: 1 })
  })

  it('keeps the node busy 2 s after the start, then frees it', () => {
    const a = acquirePreviewSlot('c1', 'pve1', 1000)
    if (a.ok) a.release()
    const early = acquirePreviewSlot('c1', 'pve1', 2000)
    expect(early).toEqual({ ok: false, retryAfterS: 1 })
    expect(acquirePreviewSlot('c1', 'pve1', 3000).ok).toBe(true)
  })

  it('stays busy while a capture is in flight, however late the next request', () => {
    expect(acquirePreviewSlot('c1', 'pve1', 0).ok).toBe(true)
    expect(acquirePreviewSlot('c1', 'pve1', 60_000).ok).toBe(false)
  })

  it('serves two nodes, or the same node name of two connections, in parallel', () => {
    expect(acquirePreviewSlot('c1', 'pve1', 0).ok).toBe(true)
    expect(acquirePreviewSlot('c1', 'pve2', 0).ok).toBe(true)
    expect(acquirePreviewSlot('c2', 'pve1', 0).ok).toBe(true)
  })

  it('releases once: a second release does not free a later capture', () => {
    const a = acquirePreviewSlot('c1', 'pve1', 0)
    if (!a.ok) throw new Error('expected a slot')
    a.release()
    const b = acquirePreviewSlot('c1', 'pve1', 2000)
    expect(b.ok).toBe(true)
    a.release()
    expect(acquirePreviewSlot('c1', 'pve1', 9000).ok).toBe(false)
  })

  it('reads the interval from VDI_PREVIEW_NODE_INTERVAL_MS, and ignores a bad value', () => {
    process.env.VDI_PREVIEW_NODE_INTERVAL_MS = '5000'
    const a = acquirePreviewSlot('c1', 'pve1', 0)
    if (a.ok) a.release()
    expect(acquirePreviewSlot('c1', 'pve1', 3000)).toEqual({ ok: false, retryAfterS: 2 })
    expect(acquirePreviewSlot('c1', 'pve1', 5000).ok).toBe(true)
    process.env.VDI_PREVIEW_NODE_INTERVAL_MS = 'abc'
    const b = acquirePreviewSlot('c2', 'pve1', 0)
    if (b.ok) b.release()
    expect(acquirePreviewSlot('c2', 'pve1', 1999).ok).toBe(false)
    expect(acquirePreviewSlot('c2', 'pve1', 2000).ok).toBe(true)
  })
})

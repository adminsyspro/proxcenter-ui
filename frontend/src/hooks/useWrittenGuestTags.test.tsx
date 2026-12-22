import { describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'

import { guestTagsKey, useNewGuestTags, useWrittenGuestTags, type WrittenGuestTags } from './useWrittenGuestTags'

const NONE: WrittenGuestTags = new Map()
const rows = [{ connId: 'a', vmid: 101, tags: ['old'] }, { connId: 'b', vmid: '101', tags: ['x'] }]
const wrote = (tags: string[], before: WrittenGuestTags = NONE) => new Map(before).set(guestTagsKey('a', '101'), tags)

describe('useWrittenGuestTags (#1630)', () => {
  it('shows the tags written since the rows were read', () => {
    const { result, rerender } = renderHook(p => useWrittenGuestTags(p.rows, p.written), { initialProps: { rows, written: NONE } })
    expect(result.current).toBe(rows)

    rerender({ rows, written: wrote(['new']) })
    expect(result.current).toEqual([{ connId: 'a', vmid: 101, tags: ['new'] }, rows[1]])
    expect(result.current[1]).toBe(rows[1])
  })

  it('goes back to the rows once read again, then follows the later writes of the same batch', () => {
    const { result, rerender } = renderHook(p => useWrittenGuestTags(p.rows, p.written), { initialProps: { rows, written: NONE } })
    const first = wrote(['new'])
    rerender({ rows, written: first })
    const fresh = [{ connId: 'a', vmid: 101, tags: ['from-pve'] }]
    rerender({ rows: fresh, written: first })
    expect(result.current).toBe(fresh)

    rerender({ rows: fresh, written: wrote(['later'], first) })
    expect(result.current[0].tags).toEqual(['later'])
  })

  it('works without any write to follow', () => {
    expect(renderHook(() => useWrittenGuestTags(rows)).result.current).toBe(rows)
  })
})

describe('useNewGuestTags (#1630)', () => {
  it('tells the open guest its tags were written elsewhere, once, and never an earlier write', () => {
    const onTags = vi.fn()
    const { rerender } = renderHook(p => useNewGuestTags(p.key, p.written, onTags), { initialProps: { key: null as string | null, written: NONE } })
    const written = wrote(['new'])
    rerender({ key: null, written })
    // Opened after the write: its panel has just read Proxmox.
    rerender({ key: guestTagsKey('a', '101'), written })
    expect(onTags).not.toHaveBeenCalled()

    const again = wrote(['newer'], written)
    rerender({ key: guestTagsKey('a', '101'), written: again })
    rerender({ key: guestTagsKey('a', '101'), written: new Map(again).set(guestTagsKey('b', '7'), ['z']) })
    expect(onTags.mock.calls).toEqual([[['newer']]])
  })
})

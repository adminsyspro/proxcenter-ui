import { useEffect, useMemo, useRef, useState } from 'react'

/** The tags written from this page since it was opened, by {@link guestTagsKey}: a new map at each write. */
export type WrittenGuestTags = ReadonlyMap<string, string[]>
export type GuestTagsWritten = (connId: string, vmid: string, tags: string[]) => void
type TaggedRow = { connId: string; vmid: string | number; tags?: string[] }

const NONE: WrittenGuestTags = new Map()

export function guestTagsKey(connId: string, vmid: string | number): string {
  return `${connId}:${vmid}`
}

/**
 * The guest rows of a panel read once, with the tags written since from any
 * selection bar of the page (#1630). Rows read again come from Proxmox: they
 * win over the writes made before.
 */
export function useWrittenGuestTags<R extends TaggedRow>(rows: R[], written: WrittenGuestTags = NONE): R[] {
  const [read, setRead] = useState({ rows, before: written })
  const before = read.rows === rows ? read.before : written

  if (read.rows !== rows) setRead({ rows, before: written })

  return useMemo(() => {
    if (written === before) return rows

    return rows.map(row => {
      const key = guestTagsKey(row.connId, row.vmid)
      const tags = written.get(key)

      return tags && tags !== before.get(key) ? { ...row, tags } : row
    })
  }, [rows, written, before])
}

/** Tells the panel of the open guest that its tags were just written from somewhere else on the page. */
export function useNewGuestTags(key: string | null, written: WrittenGuestTags = NONE, onTags: (tags: string[]) => void): void {
  const seen = useRef(written)

  useEffect(() => {
    const tags = key ? written.get(key) : undefined

    if (tags && key && tags !== seen.current.get(key)) onTags(tags)
    seen.current = written
  }, [key, written, onTags])
}

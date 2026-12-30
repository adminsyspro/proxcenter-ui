// What the current user may do with guest tags, as the browser reads it from
// GET /api/v1/connections/{id}/tag-access (#1208). The routes enforce the same
// rules (tagAccess.ts): until the answer is there, the editors stay open.

import { isZoneTag } from './tagAccess'

/** The datacenter User Tag Access as it applies to this user. */
export type TagAccess = {
  userAllow: 'free' | 'list' | 'existing' | 'none'
  privileged: boolean
  freeform: boolean
  allowedTags: string[]
  lockedTags: string[]
  caseSensitive?: boolean
  /** Tags with this prefix set the micro-segmentation zone, reserved to the provider. */
  zonePrefix?: string | null
}

type Known = TagAccess | null | undefined

/** Whether the tag sets a micro-segmentation zone the user may not change. */
export function isReservedZoneTag(access: Known, tag: string): boolean {
  return !!access?.zonePrefix && isZoneTag(tag, access.zonePrefix)
}

/** Whether the user may add or remove this tag. */
export function canChangeTagWith(access: Known, tag: string): boolean {
  if (isReservedZoneTag(access, tag)) return false
  if (!access || access.privileged) return true
  if (access.lockedTags.includes(tag)) return false

  return access.freeform || access.allowedTags.includes(tag)
}

/** Whether the user may type a tag Proxmox does not know yet. */
export function canCreateTagWith(access: Known): boolean {
  return !access || access.privileged || access.freeform
}

/** Whether no tag can be added at all. */
export function isTagReadOnly(access: Known): boolean {
  return !!access && !canCreateTagWith(access) && access.allowedTags.length === 0
}

export async function fetchTagAccess(connId: string): Promise<TagAccess | null> {
  try {
    const res = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}/tag-access`, { cache: 'no-store' })

    return res.ok ? ((await res.json())?.data ?? null) : null
  } catch (e) {
    console.error('Failed to load tag access', e)

    return null
  }
}

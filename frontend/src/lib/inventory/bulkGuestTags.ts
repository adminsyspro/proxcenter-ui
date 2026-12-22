// Tags added to and removed from a set of guests (#1630). Each guest is one PUT
// to the single-guest config route with the tags to add as `tags` and those to
// remove as `baseTags`: the route applies that difference to the tags the guest
// has in Proxmox now, so its other tags are left alone, checks the permissions
// and the datacenter User Tag Access, and writes nothing when nothing changes.
import { putGuestConfig } from '@/lib/proxmox/guestConfigClient'
import { canChangeTagWith, type TagAccess } from '@/lib/proxmox/tagAccessClient'
import { runGuestBatch, type BatchGuest, type BulkGuestResult, type GuestBatchOptions, type GuestBatchOutcome } from './guestBatch'

export type BulkTagsGuest = BatchGuest & { tags?: string[] }
export type BulkTagsChange = { add: string[]; remove: string[] }
type AccessByConn = Readonly<Record<string, TagAccess | null | undefined>>

/** Writes in flight, per host and over the batch: each is two or three short PVE calls. */
const BULK_TAGS_IN_FLIGHT = 4

export interface BulkTagsOptions extends Pick<GuestBatchOptions, 'onUpdate' | 'shouldContinue'> {
  /** The tags a guest has after its write, as the route answers them. */
  onTags?: (guest: BulkTagsGuest, tags: string[]) => void
  /** The tag settings of each cluster: Proxmox lowercases the tags of those not known as case-sensitive. */
  access?: AccessByConn
}

export function runBulkGuestTags(
  guests: ReadonlyArray<BulkTagsGuest>,
  change: BulkTagsChange,
  { onTags, access = {}, onUpdate, shouldContinue }: BulkTagsOptions = {},
): Promise<GuestBatchOutcome> {
  const runOne = async (guest: BulkTagsGuest): Promise<BulkGuestResult> => {
    const added = access[guest.connId]?.caseSensitive ? change.add : change.add.map(tag => tag.toLowerCase())

    try {
      const tags = await putGuestConfig(guest.connId, guest.type, guest.node, String(guest.vmid), {
        tags: [...new Set(added)].join(';'),
        baseTags: change.remove.join(';'),
      })

      if (tags) onTags?.(guest, tags)

      return { status: 'completed' }
    } catch (e) {
      return { status: 'failed', error: e instanceof Error ? e.message : String(e) }
    }
  }

  return runGuestBatch(guests, runOne, { perNode: BULK_TAGS_IN_FLIGHT, total: BULK_TAGS_IN_FLIGHT, onUpdate, shouldContinue })
}

const byName = (a: string, b: string) => a.localeCompare(b)

/** The tags Proxmox knows that the user may add on every cluster of the selection. */
export function addableTags(connIds: readonly string[], access: AccessByConn): string[] {
  const known = new Set(connIds.flatMap(id => access[id]?.allowedTags ?? []))

  return [...known].filter(tag => connIds.every(id => canChangeTagWith(access[id], tag))).sort(byName)
}

/** The tags of the selection the user may remove, with how many of its guests have each. */
export function removableTags(guests: ReadonlyArray<BulkTagsGuest>, access: AccessByConn): Array<{ tag: string; count: number }> {
  const counts = new Map<string, number>()
  const locked = new Set<string>()

  for (const guest of guests) {
    for (const tag of new Set(guest.tags)) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1)
      if (!canChangeTagWith(access[guest.connId], tag)) locked.add(tag)
    }
  }

  return [...counts].filter(([tag]) => !locked.has(tag)).map(([tag, count]) => ({ tag, count })).sort((a, b) => byName(a.tag, b.tag))
}

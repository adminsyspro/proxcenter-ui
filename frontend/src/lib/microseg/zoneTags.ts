// src/lib/microseg/zoneTags.ts
// A guest is in a micro-segmentation zone when it carries the tag
// `<tag_prefix><zone>`, so on a cluster a tenant does not own these tags are
// the provider's: the tenant neither adds nor removes one. A rollback, a clone
// and a restore bring back the tags of another time: they go through, and the
// guest keeps the zone it has now.
import { NextResponse } from 'next/server'

import { prisma } from '@/lib/db/prisma'
import { askThenPutBack, guestHolds, type PutBackTarget } from '@/lib/proxmox/guestPutBack'
import { isZoneTag, splitTags } from '@/lib/proxmox/tagAccess'
import { getCurrentTenantId, DEFAULT_TENANT_ID } from '@/lib/tenant'
import { getTenantInfrastructureScope } from '@/lib/tenant/infraScope'

/** The prefix a new policy starts with. */
const DEFAULT_PREFIX = 'zone-'

/** The orchestrator owns these tables: they may not exist yet. */
async function readZonePrefix(connectionId: string): Promise<string | null> {
  const [tables] = await prisma.$queryRaw<{ policies: boolean; links: boolean }[]>`
    SELECT to_regclass('microseg_policies') IS NOT NULL AS policies, to_regclass('microseg_policy_connections') IS NOT NULL AS links`
  if (!tables?.policies || !tables.links) return null
  const [row] = await prisma.$queryRaw<{ used: boolean; prefix: string | null }[]>`
    SELECT EXISTS (SELECT 1 FROM microseg_policies) AS used,
           (SELECT p.tag_prefix FROM microseg_policies p JOIN microseg_policy_connections l ON l.policy_id = p.id
             WHERE l.connection_id = ${connectionId} LIMIT 1) AS prefix`
  // No policy anywhere: micro-segmentation is not used, every tag stays free.
  return row?.used ? row.prefix || DEFAULT_PREFIX : null
}

/**
 * The prefix of the tags the current tenant may not change on this cluster,
 * or null when it may change them all: the provider, an MSP tenant on a
 * cluster of its own, an installation without micro-segmentation. Throws when
 * it cannot be read.
 */
export async function reservedZonePrefix(connectionId: string): Promise<string | null> {
  const tenantId = await getCurrentTenantId()
  if (tenantId === DEFAULT_TENANT_ID) return null
  const infra = await getTenantInfrastructureScope(tenantId, { ignoreVdcContext: true })
  if (infra.kind === 'provider' || (infra.kind === 'msp' && infra.connectionIds.has(connectionId))) return null
  return readZonePrefix(connectionId)
}

export function sameTags(a: string[], b: string[]): boolean {
  const [x, y] = [new Set(a), new Set(b)]
  return x.size === y.size && [...x].every(tag => y.has(tag))
}

export const zoneTagsOf = (tags: unknown, prefix: string) => splitTags(tags).filter(tag => isZoneTag(tag, prefix))

/** `tags` with the zone tags of `zone` in place of its own. */
export const withZoneTags = (tags: unknown, prefix: string, zone: string[]) =>
  [...splitTags(tags).filter(tag => !isZoneTag(tag, prefix)), ...zone]

// The guests whose zone is being put back.
const holds = guestHolds<string[]>('zone-tags')

export const zoneTagsHeld = holds.held

/** The zone tags being put back on a guest, asked before its tags are read. */
export const zoneTagsHold = holds.get

/** For a write that would race the correction, or lock the guest before it. */
export function zoneTagsBusy(): NextResponse {
  return NextResponse.json({ error: 'The tags of this guest are still being set up, try again in a few seconds', code: 'TAGS_BUSY' }, { status: 409 })
}

/** The zone tags the guest has, whatever an operation in progress shows for a moment. */
export function guestZoneTags(connectionId: string, vmid: string | number, prefix: string, tags: unknown, held = zoneTagsHold(connectionId, vmid)): string[] {
  return held ?? zoneTagsHold(connectionId, vmid) ?? zoneTagsOf(tags, prefix)
}

export interface ZoneKeep extends PutBackTarget {
  prefix: string
  /** The zone tags it must end with. */
  tags: string[]
}

/** Runs the Proxmox call that writes the tags of a guest, then puts its zone tags back once the task is over. */
export async function keepZoneTags<T>(keep: ZoneKeep | null, ask: () => Promise<T>): Promise<T> {
  if (!keep) return ask()
  const { prefix, tags } = keep
  const free = holds.hold(keep.connectionId, keep.vmid, tags)
  return askThenPutBack(keep, (config): Record<string, string> | null => {
    if (sameTags(zoneTagsOf(config?.tags, prefix), tags)) return null
    const next = withZoneTags(config?.tags, prefix, tags)
    return next.length > 0 ? { tags: next.join(';') } : { delete: 'tags' }
  }, { label: 'zone-tags', free, ask })
}

/** Test seam. */
export function resetZoneTagHolds(): void {
  holds.clear()
}

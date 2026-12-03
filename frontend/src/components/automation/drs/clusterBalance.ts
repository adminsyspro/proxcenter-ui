// What the cluster card of the DRS page says about balance, read from the
// balancing domains the orchestrator publishes on /drs/status.
//
// The card used to compute its own spread (memory only, against hard-coded
// 6/10 thresholds). The engine balances on a weighted CPU + memory + storage
// score against max_load_spread, so the two disagreed: the card could show an
// imbalance the engine did not see, or the reverse. Both figures now come from
// the engine.

import type { BalancingDomain } from './PlacementConstraintsCard'

export type SpreadTone = 'success' | 'warning' | 'error'

export interface ClusterSpread {
  /** Largest spread among the cluster's multi-node domains, in score points. */
  spread: number
  /** How many multi-node domains the figure was taken from. */
  domains: number
}

/**
 * Domains of one node have nowhere to move a guest to: their spread is always
 * 0 and says nothing about balance, so they are left out.
 */
const movableDomains = (domains: BalancingDomain[], clusterId: string) =>
  domains.filter(d => d.connection_id === clusterId && Array.isArray(d.nodes) && d.nodes.length > 1)

/** The spread the engine measures on this cluster, or null when it published none. */
export function clusterSpread(domains: BalancingDomain[], clusterId: string): ClusterSpread | null {
  const movable = movableDomains(domains, clusterId)

  if (movable.length === 0) return null

  return { spread: Math.max(...movable.map(d => Number(d.spread) || 0)), domains: movable.length }
}

/** Within the threshold, up to twice it, beyond. */
export function spreadTone(spread: number, threshold: number): SpreadTone {
  if (!(threshold > 0) || spread <= threshold) return 'success'

  return spread <= threshold * 2 ? 'warning' : 'error'
}

/** Reason codes the orchestrator sends in a domain stall, mapped to their i18n keys. */
const STALL_REASON_KEYS: Record<string, string> = {
  local_disks: 'stallLocalDisks',
  too_large: 'stallTooLarge',
  small_gain: 'stallSmallGain',
  affinity: 'stallAffinity',
  placement: 'stallPlacement',
  cooldown: 'stallCooldown',
  recent_start: 'stallRecentStart',
  no_load: 'stallNoLoad',
  pinned: 'stallPinned',
  storage_unread: 'stallStorageUnread',
  tag: 'stallTag',
  guest_type: 'stallGuestType'
}

export interface StallReason {
  /** i18n key under drsPage; stallOther for a code this UI does not know yet. */
  key: string
  count: number
}

export interface ClusterStall {
  sourceNodes: string[]
  reasons: StallReason[]
}

/**
 * Why the engine moves nothing on a cluster whose spread is above the
 * threshold, merged across its domains: the nodes that would have to give
 * guests away, and their guests counted by what keeps them there, most
 * frequent first. Null when no domain of the cluster is stalled.
 */
export function clusterStall(domains: BalancingDomain[], clusterId: string): ClusterStall | null {
  const stalled = movableDomains(domains, clusterId).filter(d => d.stall)

  if (stalled.length === 0) return null

  const nodes = new Set<string>()
  const counts = new Map<string, number>()

  for (const d of stalled) {
    for (const node of d.stall?.source_nodes ?? []) nodes.add(node)

    for (const [code, count] of Object.entries(d.stall?.reasons ?? {})) {
      if (!(count > 0)) continue
      const key = STALL_REASON_KEYS[code] ?? 'stallOther'

      counts.set(key, (counts.get(key) ?? 0) + count)
    }
  }

  const reasons = [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))

  return { sourceNodes: [...nodes].sort((a, b) => a.localeCompare(b)), reasons }
}

export interface PlacementConstraintChip {
  icon: string
  labelKey: string
}

/**
 * The icon and label of the cluster card chip that says what shapes
 * placement on a cluster, from the constraint kinds of its balancing
 * domains. Proxmox HA rules get their own wording only when nothing else
 * narrows placement: a network or a storage limit, when there is one, is
 * what the operator can act on in the cluster's own design.
 */
export function placementConstraintChip(kinds: Set<string>): PlacementConstraintChip {
  const network = kinds.has('network')
  const storage = kinds.has('storage')

  if (!network && !storage && kinds.has('haRule')) {
    return { icon: 'ri-shield-check-line', labelKey: 'drsPage.placementConstrainedHa' }
  }

  if (network && storage) return { icon: 'ri-git-branch-line', labelKey: 'drsPage.placementConstrainedBoth' }
  if (network) return { icon: 'ri-git-branch-line', labelKey: 'drsPage.placementConstrainedSdn' }

  return { icon: 'ri-hard-drive-2-line', labelKey: 'drsPage.placementConstrainedStorage' }
}

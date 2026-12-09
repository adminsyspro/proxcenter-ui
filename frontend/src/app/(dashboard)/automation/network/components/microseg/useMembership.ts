import { useMemo } from 'react'
import useSWR from 'swr'
import { dequal } from 'dequal'

import { MicrosegApiError, microsegApi, microsegBaseUrl } from '@/lib/microseg/api'
import { clusterGuestId } from '@/lib/microseg/pendingChanges'
import { FATAL_CODES } from '@/lib/microseg/useMicroseg'
import { MAX_POLICY_CONNECTIONS } from '@/lib/microseg/useMicrosegGroup'
import type { GuestMembership, MicrosegMembership } from '@/lib/microseg/types'

import type { MembershipView } from './zoneModel'

/** One cluster's membership read: the orchestrator's memory, no Proxmox call, at the pace of the policy read. */
function useClusterMembership(connId: string | null) {
  const api = useMemo(() => (connId ? microsegApi(connId) : null), [connId])
  const key = connId ? `${microsegBaseUrl(connId)}/membership` : null
  const { data } = useSWR<MicrosegMembership, MicrosegApiError>(key, () => api!.membership(), {
    compare: dequal,
    shouldRetryOnError: (e: MicrosegApiError) => !FATAL_CODES.has(e?.code),
  })
  return data
}

const NONE: readonly string[] = []

/**
 * Where each guest of the clusters sits as the orchestrator places it (by tag or by an assignment rule), one read per
 * cluster through its own relay, keyed by `clusterGuestId`. Same SWR machinery and revalidation as the policy read, no
 * timer of its own. Pass no cluster to read nothing (the user may not read the policy). A cluster that failed, has not
 * answered or answers `computed: false` is not in `computedClusters`: its guests are placed by their tags
 * (`zoneIdOf`). `computed` is true once at least one cluster answered a computed membership.
 */
export function useMembership(clusterIds: readonly string[] = NONE): MembershipView {
  const key = [...new Set(clusterIds.filter(Boolean))].slice(0, MAX_POLICY_CONNECTIONS).join('\n')
  const ids = useMemo(() => (key ? key.split('\n') : []), [key])
  const slot = (i: number) => ids[i] ?? null
  // A fixed list of calls, never a loop: React needs the same hooks on every render.
  const [d0, d1, d2, d3, d4, d5, d6, d7] = [
    useClusterMembership(slot(0)), useClusterMembership(slot(1)), useClusterMembership(slot(2)), useClusterMembership(slot(3)),
    useClusterMembership(slot(4)), useClusterMembership(slot(5)), useClusterMembership(slot(6)), useClusterMembership(slot(7)),
  ]
  return useMemo(() => {
    const answers = [d0, d1, d2, d3, d4, d5, d6, d7]
    const byGuest = new Map<string, GuestMembership>()
    const computedClusters = new Set<string>()
    ids.forEach((id, i) => {
      const answer = answers[i]
      if (!answer?.computed) return
      computedClusters.add(id)
      for (const g of answer.guests) byGuest.set(clusterGuestId(id, g.type, g.vmid), g)
    })
    return { byGuest, computed: computedClusters.size > 0, computedClusters }
  }, [ids, d0, d1, d2, d3, d4, d5, d6, d7])
}

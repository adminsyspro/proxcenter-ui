'use client'

import useSWR from 'swr'

import type { CephLogEntry } from '@/lib/ceph/cephLog'
import { COCKPIT_SWR_RETRY, fetchCockpitData } from './cockpitFetch'

export interface CephLogRead {
  node: string
  nodes: string[]
  total: number
  entries: CephLogEntry[]
}

type RouteRead = Omit<CephLogRead, 'nodes'> & { nodes?: string[] }

/** Every 10 s while the Logs tab is mounted, so while it is open: two PVE reads of about 0.1 s on one node. */
export const CEPH_LOG_REFRESH_MS = 10_000

const fetchLog = (u: string) => fetchCockpitData<RouteRead>(u)

/**
 * The last lines of the Ceph cluster log of a node (ui#1450). The first read
 * names no node: the route then picks the nodes that can serve the log, once,
 * and reads the first (ui#1617). Every later read names its node, and the
 * route skips that choice.
 *
 * `read` holds only lines of the node shown: when the node picked cannot be
 * read, it is null and `error` says why, never the lines of the node before
 * under the new name. `nodes`, from the first read, stays to pick another.
 */
export function useCephLog(conn: string, picked: string | null) {
  const base = `/api/v1/connections/${encodeURIComponent(conn)}/ceph/log`
  const first = useSWR<RouteRead>(base, fetchLog, {
    ...COCKPIT_SWR_RETRY,
    revalidateOnMount: true,
    revalidateOnFocus: false,
    revalidateIfStale: false,
  })
  const node = picked ?? first.data?.node ?? null
  // The first read already holds the first node's lines: no second read of them on mount.
  const fallback = node !== null && node === first.data?.node ? first.data : undefined
  const live = useSWR<RouteRead>(node ? `${base}?node=${encodeURIComponent(node)}` : null, fetchLog, {
    ...COCKPIT_SWR_RETRY,
    refreshInterval: CEPH_LOG_REFRESH_MS,
    revalidateOnMount: !fallback,
    revalidateOnFocus: false,
    fallbackData: fallback,
  })

  const data = [live.data, fallback].find(d => d !== undefined && d.node === node)
  const nodes = first.data ? first.data.nodes ?? [first.data.node] : []
  const read: CephLogRead | null = data && node ? { ...data, node, nodes } : null
  const error = (node ? live.error : first.error) as Error | undefined
  return { read, node, nodes, error, loading: first.isLoading || (node !== null && !data && !live.error) }
}

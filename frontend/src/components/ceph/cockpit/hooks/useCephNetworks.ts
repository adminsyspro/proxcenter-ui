'use client'

import useSWR from 'swr'

import type { CephNetworks } from '@/lib/ceph/serverNetworks'
import { isCephNetworks } from '@/lib/ceph/shape'

import { COCKPIT_SWR_RETRY, fetchCockpitShaped } from './cockpitFetch'

/**
 * Networks of the servers, read when the server view opens and again when a node starts or stops (`online`), never on a
 * timer: one PVE read per online node. The last reading stays on screen meanwhile.
 */
export function useCephNetworks(conn: string, online: string) {
  const { data, error, isLoading } = useSWR<CephNetworks, Error>(
    ['ceph-cockpit', 'networks', conn, online],
    () => fetchCockpitShaped(`/api/v1/connections/${encodeURIComponent(conn)}/ceph/networks`, isCephNetworks),
    { revalidateOnFocus: false, revalidateOnReconnect: false, keepPreviousData: true, ...COCKPIT_SWR_RETRY },
  )

  return { networks: data ?? null, loading: isLoading && !data, failed: error !== undefined }
}

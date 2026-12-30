'use client'

import { useMemo } from 'react'

import { degradedCount, isMultiSiteCandidate, siteLayout, siteTolerance, type SiteLayout, type SiteVerdict } from '@/lib/ceph/siteTolerance'
import type { CephInventory, CephLive } from '@/lib/ceph/types'

import { useCephCrush } from './useCephCrush'
import { INVENTORY_INTERVAL_MS } from './useCephInventory'

export interface SiteToleranceState {
  /** The sites of the cluster; null on a cluster that is not spread over sites, and until the CRUSH map is read. */
  layout: SiteLayout | null
  verdict: SiteVerdict | null
  /** A stretch cluster whose CRUSH map is on its way. */
  loading: boolean
  /** A cluster known to be spread over sites whose CRUSH map cannot be read, or no longer. */
  failed: boolean
}

/**
 * Sites and verdict of the cluster. Reads the CRUSH map (shared with the CRUSH tab) only when the inventory shows several
 * sites, at the pace of the inventory: a rule or a host that moves changes the verdict.
 */
export function useSiteTolerance(conn: string, inventory: CephInventory | null, live: CephLive | null): SiteToleranceState {
  const candidate = useMemo(() => inventory !== null && isMultiSiteCandidate(inventory), [inventory])
  const { crush, error } = useCephCrush(conn, candidate, candidate ? INVENTORY_INTERVAL_MS : 0)
  const layout = useMemo(() => (candidate && inventory && crush ? siteLayout(inventory, crush) : null), [candidate, inventory, crush])
  const degraded = inventory ? degradedCount(inventory, live) : 0
  const verdict = useMemo(
    () => (layout && inventory && crush && !error ? siteTolerance(inventory, degraded, crush, layout) : null),
    [layout, inventory, crush, degraded, error],
  )
  // Without the map, only the stretch mode tells for sure that the cluster has sites: datacenters alone may be mere labels.
  const spread = layout !== null || (candidate && !crush && inventory?.stretch?.enabled === true)

  return { layout, verdict, loading: spread && !crush && !error, failed: spread && error !== null }
}

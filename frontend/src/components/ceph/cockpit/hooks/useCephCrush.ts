'use client'

import { useState } from 'react'
import useSWR from 'swr'

import type { parseCrushMap } from '@/lib/ceph/crushRules'
import { isCrushMap } from '@/lib/ceph/shape'

import { useRevalidateErrorOnResume } from './useRevalidateErrorOnResume'
import { COCKPIT_SWR_RETRY, fetchCockpitShaped } from './cockpitFetch'

/**
 * Charge a la premiere activation de l'onglet CRUSH, puis garde en cache SWR, sans rafraichissement automatique.
 * `refreshMs` > 0 : relit la carte au montage puis a cette cadence (en pause si l'onglet est cache), pour un appelant qui en tire un verdict.
 */
export function useCephCrush(conn: string | null, active: boolean, refreshMs = 0) {
  const [seen, setSeen] = useState<string | null>(null)

  // Etat derive pendant le rendu (et non dans un effet) : react.dev, "storing information from previous renders".
  if (active && conn && seen !== conn) setSeen(conn)

  const key = conn && (active || seen === conn) ? (['ceph-cockpit', 'crush', conn] as const) : null

  const { data, error, isLoading, mutate } = useSWR<ReturnType<typeof parseCrushMap>, Error, typeof key>(
    key,
    ([, , id]: readonly [string, string, string]) => fetchCockpitShaped(`/api/v1/connections/${encodeURIComponent(id)}/ceph/crush`, isCrushMap),
    { revalidateOnFocus: false, revalidateIfStale: refreshMs > 0, refreshInterval: refreshMs, revalidateOnReconnect: false, ...COCKPIT_SWR_RETRY }
  )

  useRevalidateErrorOnResume(error, mutate)

  return { crush: data ?? null, loading: isLoading, error: (error as Error | undefined) ?? null }
}

'use client'
import { useEffect, useState } from 'react'
import type { FleetClusterSummary, FleetProblem } from '@/lib/k8s/fleet'

type Fleet = { problems: FleetProblem[] | null; summary: FleetClusterSummary[] | null; error: boolean }

/** The sweep runs every few minutes: reading its results each minute keeps the tab and the badges current. */
export const FLEET_REFRESH_MS = 60_000

/** The fleet's problems and per-cluster summary, read once the clusters are known, then every minute while the page is visible. */
export function useFleet(enabled: boolean): Fleet {
  const [fleet, setFleet] = useState<Fleet>({ problems: null, summary: null, error: false })

  useEffect(() => {
    if (!enabled) return
    const ac = new AbortController()
    const read = (url: string) => fetch(url, { cache: 'no-store', signal: ac.signal }).then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
    const load = () => Promise.all([read('/api/v1/k8s/fleet/problems'), read('/api/v1/k8s/fleet/summary')])
      .then(([p, s]) => setFleet({
        problems: Array.isArray(p?.problems) ? p.problems : [],
        summary: Array.isArray(s?.clusters) ? s.clusters : [],
        error: false,
      }))
      .catch(() => { if (!ac.signal.aborted) setFleet(f => ({ ...f, error: true })) })
    void load()
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void load() }, FLEET_REFRESH_MS)
    return () => { clearInterval(timer); ac.abort() }
  }, [enabled])

  return fleet
}

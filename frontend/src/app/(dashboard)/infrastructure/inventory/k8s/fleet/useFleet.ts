'use client'
import { useEffect, useState } from 'react'
import type { FleetClusterSummary, FleetProblem } from '@/lib/k8s/fleet'

type Fleet = { problems: FleetProblem[] | null; summary: FleetClusterSummary[] | null; error: boolean }

/** The fleet's problems and per-cluster summary, read once the clusters are known. */
export function useFleet(enabled: boolean): Fleet {
  const [fleet, setFleet] = useState<Fleet>({ problems: null, summary: null, error: false })

  useEffect(() => {
    if (!enabled) return
    const ac = new AbortController()
    const read = (url: string) => fetch(url, { cache: 'no-store', signal: ac.signal }).then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
    Promise.all([read('/api/v1/k8s/fleet/problems'), read('/api/v1/k8s/fleet/summary')])
      .then(([p, s]) => setFleet({
        problems: Array.isArray(p?.problems) ? p.problems : [],
        summary: Array.isArray(s?.clusters) ? s.clusters : [],
        error: false,
      }))
      .catch(() => { if (!ac.signal.aborted) setFleet(f => ({ ...f, error: true })) })
    return () => ac.abort()
  }, [enabled])

  return fleet
}

'use client'

import { useCallback, useEffect, useState } from 'react'

import { readUsage, type K8sNodeUsageFigures } from '@/lib/k8s/license/nodeQuota'

/**
 * The K8S add-on usage, read once when `enabled` turns true: the figures
 * (nodes licensed, nodes in use) for the provider side, null until known, for
 * a tenant or when the route cannot say; `full` whether the licence is full
 * (all a tenant learns). `reload` reads it again (after a cluster is added or removed).
 */
export function useK8sNodeQuota(enabled: boolean): { figures: K8sNodeUsageFigures | null; full: boolean; reload: () => void } {
  const [usage, setUsage] = useState<{ figures: K8sNodeUsageFigures | null; full: boolean }>({ figures: null, full: false })
  const [tick, setTick] = useState(0)

  useEffect(() => {
    if (!enabled) return
    let live = true
    void (async () => {
      const res = await fetch('/api/v1/k8s/node-quota', { cache: 'no-store' }).catch(() => null)
      const body = res?.ok ? await res.json().catch(() => null) : null
      if (live) setUsage(readUsage(body))
    })()
    return () => { live = false }
  }, [enabled, tick])

  const reload = useCallback(() => setTick(n => n + 1), [])
  return { ...usage, reload }
}

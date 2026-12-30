import { useEffect, useState } from 'react'
import type { DeployOptions } from '@/lib/k8s/forms/options'

export interface DeployOptionsState {
  options: DeployOptions | null
  /** The first answer has not come yet. */
  loading: boolean
  /** The answer shown is for another namespace than the one asked: its lists are being read again. */
  stale: boolean
  /** Why the lists could not be read (the route's error code). */
  error: string | null
}

type Loaded = { key: string; options: DeployOptions | null; error: string | null }

/** What the deployment form offers on the cluster and in `namespace` (the classes alone without one). */
export function useDeployOptions(clusterId: string, namespace: string): DeployOptionsState {
  const key = `${clusterId}/${namespace}`
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  useEffect(() => {
    let live = true
    const q = namespace ? `?namespace=${encodeURIComponent(namespace)}` : ''
    fetch(`/api/v1/k8s/clusters/${clusterId}/deploy-options${q}`, { cache: 'no-store' })
      .then(async res => ({ ok: res.ok, body: await res.json().catch(() => null) }))
      .then(({ ok, body }) => {
        if (!live) return
        if (ok && body && Array.isArray(body.storageClasses)) setLoaded({ key, options: body as DeployOptions, error: null })
        // The lists of the namespace shown before are not this one's: dropped with the failure.
        else setLoaded({ key, options: null, error: typeof body?.error === 'string' ? body.error : 'unreachable' })
      })
      .catch(() => { if (live) setLoaded({ key, options: null, error: 'unreachable' }) })
    return () => { live = false }
  }, [clusterId, namespace, key])
  const current = loaded?.key === key
  // Never another namespace's ConfigMaps and Secrets under this one's name: only the cluster's classes are kept while it loads.
  const kept = loaded?.options && !current ? { ...loaded.options, namespace: null } : loaded?.options ?? null
  return {
    options: kept,
    loading: loaded === null,
    stale: loaded !== null && !current,
    error: current ? loaded.error : null,
  }
}

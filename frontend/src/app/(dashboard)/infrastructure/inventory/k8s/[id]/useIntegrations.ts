'use client'
import { useEffect, useState } from 'react'

export interface ClusterIntegrations {
  trivy: boolean
  opencost: boolean
  hubble: boolean
  istio: boolean
  /** The Traffic view has a source: Hubble, Istio, or both. */
  traffic: boolean
}

const NONE: ClusterIntegrations = { trivy: false, opencost: false, hubble: false, istio: false, traffic: false }

/**
 * The optional components the cluster runs; none while unknown or unreadable.
 * `enabled` false (no right on the whole cluster, as for a project member):
 * the route is not called, and none is reported.
 */
export function useIntegrations(clusterId: string, refreshTick = 0, enabled = true): ClusterIntegrations {
  const [value, setValue] = useState<ClusterIntegrations>(NONE)
  useEffect(() => {
    if (!enabled) return
    const ac = new AbortController()
    fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/integrations`, { signal: ac.signal })
      .then(async res => {
        const body = res.ok ? await res.json().catch(() => null) : null
        const hubble = body?.hubble === true
        const istio = body?.istio === true
        setValue({ trivy: body?.trivy === true, opencost: body?.opencost === true, hubble, istio, traffic: hubble || istio })
      })
      .catch(() => { /* the explorer shows its core views only */ })
    return () => ac.abort()
  }, [clusterId, refreshTick, enabled])
  return enabled ? value : NONE
}

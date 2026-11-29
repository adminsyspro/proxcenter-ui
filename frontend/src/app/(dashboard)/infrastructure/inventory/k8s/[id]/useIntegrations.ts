'use client'
import { useEffect, useState } from 'react'

export interface ClusterIntegrations { trivy: boolean; opencost: boolean }

const NONE: ClusterIntegrations = { trivy: false, opencost: false }

/** The optional components the cluster runs; none while unknown or unreadable. */
export function useIntegrations(clusterId: string, refreshTick = 0): ClusterIntegrations {
  const [value, setValue] = useState<ClusterIntegrations>(NONE)
  useEffect(() => {
    const ac = new AbortController()
    fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/integrations`, { signal: ac.signal })
      .then(async res => {
        const body = res.ok ? await res.json().catch(() => null) : null
        setValue({ trivy: body?.trivy === true, opencost: body?.opencost === true })
      })
      .catch(() => { /* the explorer shows its core views only */ })
    return () => ac.abort()
  }, [clusterId, refreshTick])
  return value
}

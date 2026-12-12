'use client'
import { useEffect, useState } from 'react'

export type AuditCluster = { id: string; name: string; version?: string | null }

/** The tenant's Kubernetes clusters the Hardening selector offers beside the Proxmox connections; none when not licensed. */
export function useAuditClusters(enabled: boolean): AuditCluster[] {
  const [clusters, setClusters] = useState<AuditCluster[]>([])
  useEffect(() => {
    if (!enabled) return
    const ac = new AbortController()
    fetch('/api/v1/compliance/kubernetes', { signal: ac.signal })
      .then(async res => {
        const body = await res.json().catch(() => null)
        if (res.ok && Array.isArray(body?.clusters)) setClusters(body.clusters)
      })
      .catch(() => {})
    return () => ac.abort()
  }, [enabled])
  return enabled ? clusters : []
}

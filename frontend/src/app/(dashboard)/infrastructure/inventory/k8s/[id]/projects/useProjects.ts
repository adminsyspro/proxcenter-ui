'use client'
import { useCallback, useEffect, useState } from 'react'
import type { ProjectSummary } from '@/lib/k8s/projects/spec'
import type { ProjectAccess } from '@/lib/k8s/projects/access'
import type { MemberExposure } from '@/lib/k8s/projects/exposure'

export type ExposurePolicy = 'off' | 'Audit' | 'Enforce'

export interface ProjectsState {
  projects: ProjectSummary[]
  access: ProjectAccess | null
  /** How the cluster lets project members expose a Service; null until read. */
  memberExposure: MemberExposure | null
  /** Whether the cluster holds the members to it too (Kyverno rule): for whoever sees the whole cluster. */
  exposurePolicy: ExposurePolicy | null
  loading: boolean
  error: boolean
  reload: () => void
}

type Loaded = { key: string; projects: ProjectSummary[]; access: ProjectAccess | null; memberExposure: MemberExposure | null; exposurePolicy: ExposurePolicy | null; error: boolean }

/** The projects of a cluster the caller sees, and what it may do namespace by namespace. */
export function useProjects(clusterId: string, enabled = true): ProjectsState {
  const [tick, setTick] = useState(0)
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  // Loading until the answer for this cluster and this reload is in.
  const key = `${clusterId}:${tick}`
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    fetch(`/api/v1/k8s/clusters/${clusterId}/projects`, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((data: { projects?: ProjectSummary[]; access?: ProjectAccess; memberExposure?: MemberExposure; exposurePolicy?: ExposurePolicy }) => {
        if (!cancelled) setLoaded({ key, projects: data.projects ?? [], access: data.access ?? null, memberExposure: data.memberExposure ?? null, exposurePolicy: data.exposurePolicy ?? null, error: false })
      })
      .catch(() => { if (!cancelled) setLoaded(prev => ({ key, projects: prev?.projects ?? [], access: prev?.access ?? null, memberExposure: prev?.memberExposure ?? null, exposurePolicy: prev?.exposurePolicy ?? null, error: true })) })
    return () => { cancelled = true }
  }, [clusterId, enabled, key])
  const reload = useCallback(() => setTick(n => n + 1), [])
  return {
    projects: loaded?.projects ?? [],
    access: loaded?.access ?? null,
    memberExposure: loaded?.memberExposure ?? null,
    exposurePolicy: loaded?.exposurePolicy ?? null,
    loading: enabled && loaded?.key !== key,
    error: !!loaded?.error,
    reload,
  }
}

'use client'
import { useEffect, useState } from 'react'
import type { AccessGrant, AccessSubject } from '@/lib/k8s/access/model'

/** The lists a computation could not read in full. */
export interface Incomplete { truncated: string[]; refused: string[]; failed: string[] }

export type SubjectsState =
  | { state: 'loading' }
  | { state: 'error' }
  | ({ state: 'ready'; subjects: AccessSubject[] } & Incomplete)

export type GrantsState = { state: 'loading' } | { state: 'error' } | ({ state: 'ready'; grants: AccessGrant[] } & Incomplete)

const base = (clusterId: string) => `/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/access`
const incompleteOf = (body: any): Incomplete => ({ truncated: body?.truncated ?? [], refused: body?.refused ?? [], failed: body?.failed ?? [] })

/**
 * The subjects of a cluster's RBAC. A refresh (refreshTick > 0) asks the server
 * to reread the cluster and keeps the list on screen until the new one arrives.
 */
export function useAccessSubjects(clusterId: string, refreshTick = 0): SubjectsState {
  // The cluster the state belongs to: another cluster shows loading, a refresh keeps the list on screen.
  const [loaded, setLoaded] = useState<{ clusterId: string; value: SubjectsState }>({ clusterId, value: { state: 'loading' } })
  useEffect(() => {
    const ac = new AbortController()
    fetch(`${base(clusterId)}${refreshTick > 0 ? '?refresh=1' : ''}`, { signal: ac.signal })
      .then(async res => {
        const body = res.ok ? await res.json().catch(() => null) : null
        if (ac.signal.aborted) return
        setLoaded({ clusterId, value: Array.isArray(body?.subjects) ? { state: 'ready', subjects: body.subjects, ...incompleteOf(body) } : { state: 'error' } })
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') setLoaded({ clusterId, value: { state: 'error' } }) })
    return () => ac.abort()
  }, [clusterId, refreshTick])
  return loaded.clusterId === clusterId ? loaded.value : { state: 'loading' }
}

/** What one subject may do, read when its panel opens and again on refresh. */
export function useSubjectGrants(clusterId: string, key: string | null, refreshTick = 0): GrantsState {
  // The key the state belongs to: a panel switching subject shows loading, never the previous subject's rights.
  const [loaded, setLoaded] = useState<{ key: string | null; value: GrantsState }>({ key: null, value: { state: 'loading' } })
  useEffect(() => {
    if (!key) return
    const ac = new AbortController()
    fetch(`${base(clusterId)}?subject=${encodeURIComponent(key)}${refreshTick > 0 ? '&refresh=1' : ''}`, { signal: ac.signal })
      .then(async res => {
        const body = res.ok ? await res.json().catch(() => null) : null
        if (ac.signal.aborted) return
        setLoaded({ key, value: Array.isArray(body?.grants) ? { state: 'ready', grants: body.grants, ...incompleteOf(body) } : { state: 'error' } })
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') setLoaded({ key, value: { state: 'error' } }) })
    return () => ac.abort()
  }, [clusterId, key, refreshTick])
  return loaded.key === key ? loaded.value : { state: 'loading' }
}

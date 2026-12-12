'use client'
import { useEffect, useRef, useState } from 'react'
import type { RevisionSummary } from '@/lib/k8s/helm/release'
import { releasePath, type RevisionDetail } from './helmUi'

type Target = { namespace: string; name: string }

export type Loaded<T> = { state: 'loading' } | { state: 'error'; code: string } | { state: 'ready'; value: T }

async function getJson<T>(url: string, signal: AbortSignal): Promise<Loaded<T>> {
  const res = await fetch(url, { signal })
  const body = await res.json().catch(() => null)
  if (!res.ok) return { state: 'error', code: body?.error ?? 'unreachable' }
  return { state: 'ready', value: body as T }
}

/** The revisions of a release, read again when `tick` changes. */
export type HistoryLoaded = Loaded<RevisionSummary[]> & { fluxOwner?: string }

export function useHistory(clusterId: string, release: Target | null, tick: number): HistoryLoaded {
  const [loaded, setLoaded] = useState<HistoryLoaded>({ state: 'loading' })
  const path = release ? releasePath(clusterId, release) : null
  useEffect(() => {
    if (!path) return
    const ac = new AbortController()
    getJson<{ revisions: RevisionSummary[]; fluxOwner?: string }>(path, ac.signal)
      .then(r => setLoaded(r.state === 'ready'
        ? { state: 'ready', value: r.value.revisions ?? [], ...(r.value.fluxOwner ? { fluxOwner: r.value.fluxOwner } : {}) }
        : r))
      .catch(err => { if ((err as Error).name !== 'AbortError') setLoaded({ state: 'error', code: 'unreachable' }) })
    return () => ac.abort()
  }, [path, tick])
  return loaded
}

/** Revisions in full, by number, each read once per release. */
export function useRevisions(clusterId: string, release: Target | null, wanted: number[]): Record<number, Loaded<RevisionDetail>> {
  const [byRevision, setByRevision] = useState<Record<string, Record<number, Loaded<RevisionDetail>>>>({})
  // Revisions asked for already: a revision's content never changes.
  const requested = useRef(new Set<string>())
  const path = release ? releasePath(clusterId, release) : null
  const key = wanted.join(',')
  useEffect(() => {
    if (!path || !key) return
    const store = (rev: number, r: Loaded<RevisionDetail>) => setByRevision(prev => ({ ...prev, [path]: { ...prev[path], [rev]: r } }))
    for (const rev of key.split(',').map(Number)) {
      const id = `${path}#${rev}`
      if (requested.current.has(id)) continue
      requested.current.add(id)
      getJson<RevisionDetail>(`${path}/revisions/${rev}`, new AbortController().signal)
        .then(r => {
          if (r.state === 'error') requested.current.delete(id)
          store(rev, r)
        })
        .catch(() => { requested.current.delete(id); store(rev, { state: 'error', code: 'unreachable' }) })
    }
  }, [path, key])
  return path ? byRevision[path] ?? {} : {}
}

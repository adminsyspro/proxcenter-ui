// What the orchestrator's Kubernetes sweep stores (internal/k8sfleet): the
// problems of every cluster, the last sweep of each, a search index, and the
// sweep's settings. Read for the clusters of the caller's tenant only.

import { orchestratorFetch } from '@/lib/orchestrator/client'
import type { MonitoringSettings } from './monitoringSettings'

export type { MonitoringSettings } from './monitoringSettings'
export { MONITORING_BOUNDS, validMonitoringSettings } from './monitoringSettings'

/** The clusters one orchestrator call may name. */
const CHUNK = 200
const TIMEOUT_MS = 10_000

export type FleetSeverity = 'critical' | 'warning'

export interface FleetProblem {
  clusterId: string
  clusterName?: string
  key: string
  kind: string
  namespace?: string
  name: string
  reason: string
  reasons: string[]
  detail?: string
  severity: FleetSeverity
  pods: number
  samplePod?: string
  firstSeen: string
  lastSeen: string
  alerted: boolean
}

export interface FleetClusterSummary {
  clusterId: string
  clusterName?: string
  critical: number
  warning: number
  sweptAt: string | null
  ok: boolean
  error?: string
  truncated: string[]
}

export interface FleetObject {
  clusterId: string
  clusterName?: string
  kind: string
  namespace?: string
  name: string
  uid: string
  status?: string
}

function chunks(ids: string[]): string[][] {
  const out: string[][] = []
  for (let i = 0; i < ids.length; i += CHUNK) out.push(ids.slice(i, i + CHUNK))
  return out
}

async function eachChunk<T>(ids: string[], path: string, pick: (body: any) => T[]): Promise<{ ok: boolean; rows: T[] }> {
  try {
    const parts = await Promise.all(chunks(ids).map(c =>
      orchestratorFetch<any>(`${path}?${new URLSearchParams({ clusters: c.join(',') }).toString()}`, { timeout: TIMEOUT_MS })))
    return { ok: true, rows: parts.flatMap(pick) }
  } catch {
    return { ok: false, rows: [] }
  }
}

export async function fetchFleetProblems(ids: string[]): Promise<{ ok: boolean; problems: FleetProblem[] }> {
  const r = await eachChunk<FleetProblem>(ids, '/k8s/fleet/problems', b => b?.problems ?? [])
  return { ok: r.ok, problems: r.rows }
}

export async function fetchFleetSummary(ids: string[]): Promise<{ ok: boolean; clusters: FleetClusterSummary[] }> {
  const r = await eachChunk<FleetClusterSummary>(ids, '/k8s/fleet/summary', b => b?.clusters ?? [])
  return { ok: r.ok, clusters: r.rows }
}

/** Objects whose name holds q; `incomplete` lists the clusters whose index may miss some (sweep failed, cut, or not run yet). */
export async function searchFleet(ids: string[], q: string, kind?: string, limit = 50): Promise<{ ok: boolean; objects: FleetObject[]; more: boolean; incomplete: string[] }> {
  if (ids.length === 0) return { ok: true, objects: [], more: false, incomplete: [] }
  try {
    let more = false
    const incomplete: string[] = []
    const parts = await Promise.all(chunks(ids).map(async c => {
      const p = new URLSearchParams({ clusters: c.join(','), q, limit: String(limit) })
      if (kind) p.set('kind', kind)
      const b = await orchestratorFetch<{ objects: FleetObject[]; more: boolean; incomplete?: string[] }>(`/k8s/fleet/search?${p.toString()}`, { timeout: TIMEOUT_MS })
      more = more || !!b?.more
      incomplete.push(...(b?.incomplete ?? []))
      return b?.objects ?? []
    }))
    const objects = parts.flat()
    return { ok: true, objects: objects.slice(0, limit), more: more || objects.length > limit, incomplete }
  } catch {
    return { ok: false, objects: [], more: false, incomplete: [] }
  }
}

export async function getMonitoringSettings(): Promise<{ ok: boolean; value?: MonitoringSettings }> {
  try {
    return { ok: true, value: await orchestratorFetch<MonitoringSettings>('/k8s/fleet/settings', { timeout: TIMEOUT_MS }) }
  } catch {
    return { ok: false }
  }
}

export async function saveMonitoringSettings(s: MonitoringSettings): Promise<{ ok: boolean; value?: MonitoringSettings }> {
  try {
    return { ok: true, value: await orchestratorFetch<MonitoringSettings>('/k8s/fleet/settings', { method: 'PUT', body: s }) }
  } catch {
    return { ok: false }
  }
}

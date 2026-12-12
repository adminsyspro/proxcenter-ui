// The Kubernetes events the orchestrator stores (its collector reads every
// cluster every few minutes), read back for the history, and their retention.

import { orchestratorFetch } from '@/lib/orchestrator/client'
import type { TimelineEntry } from './server/timeline'

/** One row of GET /k8s/events. */
export interface StoredEvent {
  clusterId: string
  uid: string
  kind: string
  namespace?: string
  name: string
  type: string
  reason: string
  message: string
  count: number
  firstSeen: string
  lastSeen: string
}

export interface EventSettings { retentionDays: number }

/** The orchestrator's own cap per read. */
const STORED_LIMIT = 5000
/** An orchestrator that hangs must not hold the history: the live events are served without it. */
const STORED_TIMEOUT_MS = 8000

/** RFC 3339 in UTC without fractions, the form every history entry uses (entries are sorted as text). */
function utc(at: string): string {
  const d = new Date(at)
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

export function storedEventEntry(e: StoredEvent): TimelineEntry {
  const at = utc(e.lastSeen)
  const firstAt = utc(e.firstSeen)
  return {
    source: 'event',
    uid: e.uid,
    at,
    ...(firstAt && firstAt < at ? { firstAt } : {}),
    kind: e.kind.toLowerCase(),
    ...(e.namespace ? { namespace: e.namespace } : {}),
    name: e.name,
    type: e.type,
    reason: e.reason,
    message: e.message.slice(0, 2000),
    count: e.count,
  }
}

/**
 * The stored events of a cluster seen within [since, until]; ok false when the
 * store cannot be read, truncated when the period holds more than one read brings.
 */
export async function fetchStoredEvents(clusterId: string, since: string, until: string, namespace?: string): Promise<{ ok: boolean; entries: TimelineEntry[]; truncated: boolean }> {
  const q = new URLSearchParams({ cluster: clusterId, since, until, limit: String(STORED_LIMIT) })
  if (namespace) q.set('namespace', namespace)
  try {
    const body = await orchestratorFetch<{ events: StoredEvent[] }>(`/k8s/events?${q.toString()}`, { timeout: STORED_TIMEOUT_MS })
    const events = body.events ?? []
    return { ok: true, entries: events.map(storedEventEntry), truncated: events.length >= STORED_LIMIT }
  } catch {
    return { ok: false, entries: [], truncated: false }
  }
}

export async function getEventSettings(): Promise<{ ok: boolean; value?: EventSettings }> {
  try {
    return { ok: true, value: await orchestratorFetch<EventSettings>('/k8s/events/settings', { timeout: STORED_TIMEOUT_MS }) }
  } catch {
    return { ok: false }
  }
}

export async function saveEventSettings(retentionDays: number): Promise<{ ok: boolean; value?: EventSettings }> {
  try {
    return { ok: true, value: await orchestratorFetch<EventSettings>('/k8s/events/settings', { method: 'PUT', body: { retentionDays } }) }
  } catch {
    return { ok: false }
  }
}

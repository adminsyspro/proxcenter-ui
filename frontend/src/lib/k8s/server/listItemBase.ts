import type { ResourceListItem } from '../types'

/** An RFC 3339 timestamp without milliseconds, '' when absent or invalid. */
export function rfc3339(ts: Date | string | undefined): string {
  if (!ts) return ''
  const d = typeof ts === 'string' ? new Date(ts) : ts
  if (Number.isNaN(d.getTime())) return ''
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** The common part of a list row: kind, namespace, name, uid, creation time and an empty summary. */
export function base(kind: string, obj: any): ResourceListItem {
  const meta = obj?.metadata ?? {}
  return {
    kind,
    namespace: meta.namespace ?? undefined,
    name: meta.name ?? '',
    uid: meta.uid ?? '',
    createdAt: rfc3339(meta.creationTimestamp),
    summary: {},
  }
}

/** The rows the explorer shows of one kind. */
export const LIST_CAP = 500
/** What it asks for: one more tells that the list goes on. */
export const LISTED = { limit: LIST_CAP + 1 }

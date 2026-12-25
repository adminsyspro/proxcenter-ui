import type { TaskInitiator } from '@/lib/audit/taskInitiators'

/** One entry of GET /api/v1/events: a Proxmox task or a line of the cluster log. */
export interface FeedEvent {
  id: string
  ts: string
  /** Tasks only: null while the task runs. */
  endTs?: string | null
  level: 'info' | 'warning' | 'error'
  category: 'task' | 'log'
  type: string
  typeLabel: string
  entity: string
  /** Tasks only: name of the guest, when the task is about one. */
  entityName?: string | null
  node: string
  user: string
  /** Null on a log line. */
  status: string | null
  duration?: string
  durationSec?: number
  message: string
  connectionId: string
  connectionName: string
  source: 'proxmox-task' | 'proxmox-log'
  /** ProxCenter user behind the task, when the audit journal knows it. */
  initiatedBy?: TaskInitiator
}

export interface EventsResponse {
  data?: FeedEvent[]
}

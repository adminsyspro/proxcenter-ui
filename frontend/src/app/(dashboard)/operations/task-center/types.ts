/**
 * What GET /api/v1/orchestrator/jobs puts in `metadata`, the fields this page
 * reads. Each job type fills its own; a type alias, not an interface, so a row
 * still fits the open record of lib/tasks/jobActions.
 */
export type TaskCenterJobMetadata = {
  connectionId?: string
  /** UPID of the Proxmox task (DRS, host drain guest). */
  taskId?: string
  error?: string | null
  // Migrations
  sourceConnectionId?: string
  batchId?: string | null
  targetVmid?: number | null
  currentStep?: string | null
  route?: string
  migrationStatus?: string
  migrationType?: string | null
  cutoverMode?: string | null
  projectedDowntimeSec?: number | null
}

/** One row of GET /api/v1/orchestrator/jobs. */
export interface TaskCenterJob {
  id: string
  name: string
  type: string
  status: string
  progress: number
  startedAt?: string | null
  endedAt?: string | null
  createdAt?: string
  detail: string
  target: string
  metadata?: TaskCenterJobMetadata
}

export interface JobStats {
  total: number
  running: number
  pending: number
  failed: number
}

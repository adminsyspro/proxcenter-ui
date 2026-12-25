import type { AggregatedStorage } from '@/lib/proxmox/storage'
import type { TenantFacet } from '@/lib/storage/tenantFacets'

/** One row of GET /api/v1/storage. The page falls back on `nodes`, which the route does not send. */
export type StorageRow = AggregatedStorage & { nodes?: string[] }

export interface StorageConnection {
  id: string
  name: string
  tenantId: string
}

/** A connection the fleet scan could not read. */
export interface UnavailableConnection {
  connId: string
  connName: string
  tenantId: string
  tenantName: string | null
}

export interface StorageResponse {
  data?: StorageRow[]
  connections?: StorageConnection[]
  unavailable?: UnavailableConnection[]
  /** Only for a caller that reads the whole fleet (issue #609). */
  tenants?: TenantFacet[]
}

import type { AuditActorRow } from '@/components/security/AuditActorCell'

/** One row of GET /api/v1/audit (getAuditLogs keeps the snake_case wire shape). */
export interface AuditLogRow extends AuditActorRow {
  id: string
  timestamp: string
  user_id: string | null
  action: string
  category: string
  resource_type: string | null
  resource_id: string | null
  resource_name: string | null
  /** The JSON payload of the action, serialised. */
  details: string | null
  ip_address: string | null
  user_agent: string | null
  status: string
  error_message: string | null
  tenant_id: string
}

export interface AuditResponse {
  data?: AuditLogRow[]
  meta?: { total: number; limit: number; offset: number }
  error?: string
}

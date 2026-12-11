// The Proxmox connection a Kubernetes cluster is linked to. For a deployed
// cluster it is where its VMs are: the VM rights of a worker change and of a
// deletion are checked on it, its node mapping and its DRS rules name it. So
// it is never taken from a request as it comes: an imported cluster may be
// linked to a connection of its own tenant that the caller may view, and a
// deployed cluster keeps the one its deployment recorded.

import { getConnectionByIdOrNull } from '@/lib/connections/getConnection'
import { checkPermission, PERMISSIONS } from '@/lib/rbac'

const MAX_ID = 100

export type LinkableConnection = { ok: true; id: string | null } | { ok: false }

/** The connection `value` names when the caller may link a cluster to it; null or '' unlinks. */
export async function linkableConnection(tenantId: string, value: unknown): Promise<LinkableConnection> {
  if (value === null || value === '') return { ok: true, id: null }
  if (typeof value !== 'string' || value.length > MAX_ID) return { ok: false }
  try {
    // Bound to the tenant: another tenant's connection reads as absent.
    if (!(await getConnectionByIdOrNull(value, tenantId))) return { ok: false }
    if (await checkPermission(PERMISSIONS.CONNECTION_VIEW, 'connection', value)) return { ok: false }
  } catch {
    return { ok: false }
  }
  return { ok: true, id: value }
}

const MAX_NAME = 100

/** A cluster's display name: a short text, trimmed; null when it is not one. */
export function clusterDisplayName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.trim()
  return name && name.length <= MAX_NAME ? name : null
}

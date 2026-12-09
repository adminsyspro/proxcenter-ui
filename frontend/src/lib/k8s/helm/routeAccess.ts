import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import type { BuildKubeClientInput } from '@/lib/k8s/server/client'
import type { SanitizedCredential } from '@/lib/k8s/types'
import { isNamespace, isReleaseName } from './release'

type Permission = typeof PERMISSIONS.K8S_VIEW | typeof PERMISSIONS.K8S_MANAGE

export type HelmAccess =
  | { ok: true; tenantId: string; clusterId: string; clusterName: string; credential: SanitizedCredential; input: BuildKubeClientInput; response?: undefined }
  | { ok: false; response: Response; tenantId?: undefined; clusterId?: undefined; clusterName?: undefined; credential?: undefined; input?: undefined }

/** The permission, the tenant and its cluster, as every Helm route needs them. */
export async function requireHelmCluster(id: string, permission: Permission): Promise<HelmAccess> {
  const denied = await requireK8sClusterPermission(permission, id)
  if (denied) return { ok: false, response: denied }
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return { ok: false, response: tenant.response }
  const found = await getClusterWithCredential(tenant.tenantId, id)
  if (!found) return { ok: false, response: NextResponse.json({ error: 'Cluster not found' }, { status: 404 }) }
  return {
    ok: true,
    tenantId: tenant.tenantId,
    clusterId: id,
    clusterName: found.row.name,
    credential: found.credential,
    input: credToInput({ clusterId: id, credentialVersion: found.row.credentialVersion, cred: found.credential }),
  }
}

/** The namespace and release of the path, or the 400 answer. */
export function releaseTarget(namespace: string, name: string): { ok: true; response?: undefined } | { ok: false; response: Response } {
  if (!isNamespace(namespace) || !isReleaseName(name)) {
    return { ok: false, response: NextResponse.json({ error: 'invalid_release' }, { status: 400 }) }
  }
  return { ok: true }
}

const STATUS_BY_ERROR: Record<string, number> = { not_found: 404, forbidden: 403, auth_failed: 502, unreachable: 502, config: 502 }

/** A failed cluster read as an answer. */
export function readFailure(errorCode: string | undefined): Response {
  return NextResponse.json({ error: errorCode ?? 'unreachable' }, { status: STATUS_BY_ERROR[errorCode ?? ''] ?? 502 })
}

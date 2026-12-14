import { NextResponse } from 'next/server'
import { PERMISSIONS, type KubernetesNamespaceScope } from '@/lib/rbac'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { namespaceInScope, requireK8sNamespaceScope } from '@/lib/k8s/namespaceScope'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import type { BuildKubeClientInput } from '@/lib/k8s/server/client'
import type { SanitizedCredential } from '@/lib/k8s/types'
import { getPrincipal } from '@/lib/auth/principal'
import { actAsUser, writableNamespaces, type Impersonation } from '@/lib/k8s/relay/actAs'
import { isNamespace, isReleaseName } from './release'

type Permission = typeof PERMISSIONS.K8S_VIEW | typeof PERMISSIONS.K8S_MANAGE

export type HelmAccess =
  | { ok: true; tenantId: string; clusterId: string; clusterName: string; credential: SanitizedCredential; input: BuildKubeClientInput; scope: KubernetesNamespaceScope; response?: undefined }
  | { ok: false; response: Response; tenantId?: undefined; clusterId?: undefined; clusterName?: undefined; credential?: undefined; input?: undefined; scope?: undefined }

/**
 * The permission, the tenant and its cluster, as every Helm route needs them.
 * `projects`: a route that keeps to `scope` also lets a project member in (see
 * requireK8sNamespaceScope); without it, a project member is refused.
 */
export async function requireHelmCluster(id: string, permission: Permission, opts: { projects?: boolean } = {}): Promise<HelmAccess> {
  let scope: KubernetesNamespaceScope = { all: true }
  if (opts.projects) {
    const access = await requireK8sNamespaceScope(permission, id)
    if (access.response) return { ok: false, response: access.response }
    scope = access.scope
  } else {
    const denied = await requireK8sClusterPermission(permission, id)
    if (denied) return { ok: false, response: denied }
  }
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
    scope,
  }
}

/**
 * Reading one release: k8s.view on the cluster, or in the project holding its
 * namespace.
 */
export async function requireHelmRelease(id: string, namespace: string): Promise<HelmAccess> {
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW, { projects: true })
  if (!access.ok) return access
  if (!namespaceInScope(access.scope, namespace)) {
    return { ok: false, response: NextResponse.json({ error: `Permission denied: ${PERMISSIONS.K8S_VIEW}` }, { status: 403 }) }
  }
  return access
}

type Granted = Extract<HelmAccess, { ok: true }>

const denied = (code: string, status = 403) => ({ ok: false as const, response: NextResponse.json({ error: code }, { status }) })

/**
 * Who a Helm write in `namespace` runs as, after requireHelmCluster(k8s.manage,
 * { projects: true }). With k8s.manage on the whole cluster: ProxCenter's
 * credential, as always (`as` undefined). A project member writes only in a
 * namespace of its projects, and only as itself: a chart writes whatever
 * objects it carries, so Kubernetes, not ProxCenter, keeps it to what the
 * member's role there allows (a cluster-wide object is refused). That needs
 * the cluster's relay switch on, and the write role in that namespace
 * (k8s.manage and k8s.exec, the pod terminal on); else the member reads only.
 */
export async function helmWriteAs(access: Granted, namespace: string): Promise<{ ok: true; as?: Impersonation; response?: undefined } | { ok: false; response: Response }> {
  if (access.scope.all) return { ok: true }
  if (!namespaceInScope(access.scope, namespace)) return denied(`Permission denied: ${PERMISSIONS.K8S_MANAGE}`)
  const p = await getPrincipal()
  const principal = p.ok ? p.principal : null
  if (principal?.kind !== 'session' || !principal.userId || !principal.userEmail) return denied(`Permission denied: ${PERMISSIONS.K8S_MANAGE}`)
  const r = await actAsUser(access.tenantId, access.clusterId, { id: principal.userId, email: principal.userEmail })
  if (!r.ok) return denied(r.code, r.status)
  if (!writableNamespaces(r.grants).includes(namespace)) return denied('member_read_only')
  return { ok: true, as: r.as }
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

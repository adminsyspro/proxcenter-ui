// The identity the UI's own calls carry into a cluster for a user without
// k8s.manage on the whole of it (a project member, a cluster-wide reader):
// the kubectl console and Helm run as that user (Kubernetes impersonation,
// through the orchestrator), never with ProxCenter's credential. Its groups
// are the ones the kubectl relay hands out, from the user's ProxCenter rights
// as the UI reads them (the ceiling an administrator puts on personal
// kubeconfigs leaves the UI alone), so Kubernetes itself keeps the user to its
// namespaces and to its role there.
//
// It needs what the relay needs: the cluster's relay switch on, which checked
// that ProxCenter's credential may impersonate and lets ProxCenter write the
// group bindings. Off, such a user has neither the console nor Helm writes.

import { prisma } from '@/lib/db/prisma'
import { grantsEmpty, type AccessGrants } from '../userAccess/plan'
import { rightsGrants } from '../userAccess/service'
import { ensureBindings } from './bindingCache'
import { MAX_GROUPS, relayGroups, relayUserName, validRelayName } from './identity'

export interface Impersonation { user: string; groups: string[] }

export type ActAsResult =
  | { ok: true; as: Impersonation; grants: AccessGrants; status?: undefined; code?: undefined }
  | { ok: false; status: 403 | 502; code: 'impersonation_off' | 'no_rights' | 'too_many_namespaces' | 'bindings_failed'; as?: undefined; grants?: undefined }

/** Whether the cluster lets its users act as themselves (its relay switch). */
export async function impersonationEnabled(tenantId: string, clusterId: string): Promise<boolean> {
  const cluster = await prisma.kubernetesCluster.findUnique({ where: { id: clusterId }, select: { tenantId: true, relayEnabled: true } })
  return !!cluster && cluster.tenantId === tenantId && cluster.relayEnabled
}

/** The namespaces where the grants write: a project's owner (admin) or member (edit) role. */
export function writableNamespaces(grants: AccessGrants): string[] {
  return Object.entries(grants.namespaces).filter(([, role]) => role !== 'view').map(([ns]) => ns)
}

/** Who a user's call acts as in the cluster, the bindings of its groups made sure of. */
export async function actAsUser(tenantId: string, clusterId: string, user: { id: string; email: string }): Promise<ActAsResult> {
  if (!(await impersonationEnabled(tenantId, clusterId))) return { ok: false, status: 403, code: 'impersonation_off' }
  const grants = await rightsGrants(user.id, tenantId, clusterId)
  if (grantsEmpty(grants)) return { ok: false, status: 403, code: 'no_rights' }
  const groups = relayGroups(grants)
  if (groups.length > MAX_GROUPS || !groups.every(validRelayName)) return { ok: false, status: 403, code: 'too_many_namespaces' }
  if (!(await ensureBindings(tenantId, clusterId, grants))) return { ok: false, status: 502, code: 'bindings_failed' }
  return { ok: true, as: { user: relayUserName(user.id, user.email), groups }, grants }
}

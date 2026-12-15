// How the members of a cluster's projects may expose a Service when they
// deploy through ProxCenter (the deployment form, a YAML import). A NodePort
// opens a port on every node of the cluster, a LoadBalancer takes an address
// of its pool: an administrator of the cluster decides which of them a member
// may ask for. A ClusterIP stays inside the cluster and is always allowed,
// unless it claims addresses of its own (externalIPs): the nodes then take
// their traffic, which goes with the NodePort permission.
//
// It bounds what goes through ProxCenter's apply. The kubectl console and Helm
// act as the member in the cluster, under Kubernetes' `edit` role, which
// writes any Service: this setting does not reach them.

import { prisma } from '@/lib/db/prisma'
import type { ServiceExposure } from '../server/manifest'

export interface MemberExposure { nodePort: boolean; loadBalancer: boolean }

export const DEFAULT_MEMBER_EXPOSURE: MemberExposure = { nodePort: false, loadBalancer: true }

/** The setting of a cluster of the tenant; the defaults for one that is not found. */
export async function getMemberExposure(tenantId: string, clusterId: string): Promise<MemberExposure> {
  const row = await prisma.kubernetesCluster.findUnique({ where: { id: clusterId }, select: { tenantId: true, memberNodePort: true, memberLoadBalancer: true } })
  if (!row || row.tenantId !== tenantId) return { ...DEFAULT_MEMBER_EXPOSURE }
  return { nodePort: row.memberNodePort, loadBalancer: row.memberLoadBalancer }
}

/** Saves the setting; false when the cluster is not one of the tenant. */
export async function setMemberExposure(tenantId: string, clusterId: string, value: MemberExposure): Promise<boolean> {
  const r = await prisma.kubernetesCluster.updateMany({ where: { id: clusterId, tenantId }, data: { memberNodePort: value.nodePort, memberLoadBalancer: value.loadBalancer } })
  return r.count > 0
}

/** The setting as a request body carries it: both switches, each a boolean. */
export function parseMemberExposure(body: unknown): MemberExposure | null {
  const b = body as { nodePort?: unknown; loadBalancer?: unknown } | null
  if (!b || typeof b.nodePort !== 'boolean' || typeof b.loadBalancer !== 'boolean') return null
  return { nodePort: b.nodePort, loadBalancer: b.loadBalancer }
}

/** The exposures the setting allows, as the apply checks them. */
export function allowedExposures(e: MemberExposure): Set<ServiceExposure> {
  const out = new Set<ServiceExposure>()
  if (e.nodePort) out.add('NodePort')
  if (e.loadBalancer) out.add('LoadBalancer')
  return out
}

// The nodes of a cluster about to be added (import, or a kubeconfig of
// another cluster), read before the quota transaction. A cluster whose nodes
// cannot be counted is refused, with a reason the dialog can act on: the
// cluster did not answer (retry), the kubeconfig may not read the node list
// (the role to apply, bound to its identity), or anything else.

import { NextResponse } from 'next/server'

import { checkConnectivity, checkNodeAccess } from '@/lib/k8s/orchestrator'
import type { SanitizedCredential } from '@/lib/k8s/types'

import { K8S_CLUSTER_UNREACHABLE, K8S_NODES_FORBIDDEN, K8S_NODES_UNCOUNTABLE } from './nodeQuota'

export type ClusterNodes = { ok: true; ready?: number; total: number } | { ok: false; response: Response }

const refuse = (status: number, body: Record<string, unknown>): ClusterNodes => ({ ok: false, response: NextResponse.json(body, { status }) })

export async function readClusterNodes(cred: SanitizedCredential): Promise<ClusterNodes> {
  const probe = await checkConnectivity(cred)
  const total = probe.value?.nodesTotal
  if (typeof total === 'number') return { ok: true, ready: probe.value?.nodesReady, total }
  // Credentials the API server refuses: nothing to tell about the nodes.
  if (!probe.ok && probe.value?.state === 'auth_failed') return refuse(422, { error: K8S_NODES_UNCOUNTABLE })
  if (!probe.ok) return refuse(503, { error: K8S_CLUSTER_UNREACHABLE })
  const access = await checkNodeAccess(cred)
  if (!access.reachable) return refuse(503, { error: K8S_CLUSTER_UNREACHABLE })
  if (access.allowed === false) return refuse(422, { error: K8S_NODES_FORBIDDEN, subject: access.subject })
  return refuse(422, { error: K8S_NODES_UNCOUNTABLE })
}

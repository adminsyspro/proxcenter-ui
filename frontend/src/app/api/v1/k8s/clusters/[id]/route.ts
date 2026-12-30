export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { requireK8sNamespaceScope } from '@/lib/k8s/namespaceScope'
import { deleteClusterAssignments } from '@/lib/k8s/projects/repository'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { sanitizeKubeconfig } from '@/lib/k8s/kubeconfig'
import {
  getClusterWithCredential, replaceCredential, updateMeta, persistHealth, deleteCluster, deleteClusterNodes, getNodeMapping, toMemberView,
} from '@/lib/k8s/repository'
import { checkConnectivity, fetchHealth, invalidateClient } from '@/lib/k8s/orchestrator'
import { clusterNodesOf, refusalCode, withK8sNodeQuota } from '@/lib/k8s/license/nodeUsage'
import { quotaResponseForCaller } from '@/lib/k8s/license/audience'
import { readClusterNodes } from '@/lib/k8s/license/clusterCount'
import { destroyClusterNodes } from '@/lib/k8s/server/destroyClusterNodes'
import { requireK8sProvision } from '@/lib/k8s/requireK8sProvision'
import { requireProvisionTarget } from '@/lib/k8s/provisionAccess'
import { destroyProvisionRun, detachProvisionRun } from '@/lib/k8s/provisionOrchestrator'
import { removeClusterRules } from '@/lib/k8s/infra/drsRules'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { cleanupClusterInfra, clusterCsiVolumes, type Leftovers } from '@/lib/k8s/infra/cleanup'
import { clusterClosed, relayClusterRemoved } from '@/lib/k8s/userAccess/hooks'
import { clusterDisplayName, linkableConnection } from '@/lib/k8s/linkedConnection'
import { trimEndChar } from '@/lib/trimChars'

type Ctx = { params: Promise<{ id: string }> }

/** The cluster's row, its health probed afresh with ?refresh=1. A project member reads it too. */
async function handleGet(req: Request, ctx: Ctx) {
  const access = await requireK8sNamespaceScope(PERMISSIONS.K8S_VIEW, (await ctx.params).id); if (access.response) return access.response
  const tenant = await resolveStrictTenant(); if (!tenant.ok) return tenant.response
  const { id } = await ctx.params

  const found = await getClusterWithCredential(tenant.tenantId, id)
  if (!found) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })

  // A project member gets the cluster's name and state, never its infrastructure.
  const view = access.scope.all ? (row: any) => row : toMemberView
  const refresh = new URL(req.url).searchParams.get('refresh') === '1'
  if (!refresh) return NextResponse.json({ cluster: view(found.row) }, { status: 200 })

  const h = await fetchHealth({ clusterId: id, credentialVersion: found.row.credentialVersion, cred: found.credential })
  const health = h.ok ? h.value! : { state: 'unreachable' as const, errorMessage: h.error }
  // persistHealth returns the post-persist public row: respond with it so the
  // client sees the fresh healthState/lastHealthAt, not the pre-probe snapshot.
  const persisted = await persistHealth(tenant.tenantId, id, health)
  if (health.state === 'auth_failed') {
    await audit({ action: 'health', category: 'k8s', resourceType: 'kubernetesCluster', resourceId: id, status: 'failure' })
  }
  return NextResponse.json({ cluster: view(persisted ?? found.row), health: access.scope.all ? health : { state: health.state } }, { status: 200 })
}

/** Same API server, read loosely (case of the host, a trailing slash): the same cluster. */
function sameApiServer(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
  const norm = (u: string) => {
    try { const x = new URL(u); return `${x.protocol}//${x.host.toLowerCase()}${trimEndChar(x.pathname, '/')}` } catch { return trimEndChar(u.trim(), '/') }
  }
  return norm(a) === norm(b)
}

/**
 * Replaces a cluster's kubeconfig. The same cluster (same API server; the
 * cluster UID is not recorded) is never refused: rotating its credential
 * keeps an existing cluster operable, and the nodes the new credential reads
 * are stored when it can read them. A kubeconfig of ANOTHER cluster is added
 * under the K8S add-on like an import: its nodes are read before the
 * transaction (refused with the reason when they cannot be counted), then
 * counted against those this cluster already counts, in the same locked
 * transaction as the replacement. The refusal answered, or null once replaced.
 */
async function replaceUnderQuota(tenantId: string, id: string, current: { apiServerUrl?: unknown }, cred: Parameters<typeof replaceCredential>[2], name: string): Promise<Response | null> {
  if (sameApiServer(current.apiServerUrl, cred.apiServerUrl)) {
    const probe = await checkConnectivity(cred)
    const total = probe.value?.nodesTotal
    await replaceCredential(tenantId, id, cred, typeof total === 'number' ? { nodes: { ready: probe.value?.nodesReady, total } } : {})
    return null
  }
  const refused = async (res: Response) => {
    await audit({ action: 'update', category: 'k8s', resourceType: 'kubernetesCluster', resourceId: id, resourceName: name, status: 'failure', details: { error: await refusalCode(res) } })
    return quotaResponseForCaller(res)
  }
  const read = await readClusterNodes(cred)
  if ('response' in read) return refused(read.response)
  const replaced = await withK8sNodeQuota(
    async tx => Math.max(0, read.total - await clusterNodesOf(tx, id)),
    tx => replaceCredential(tenantId, id, cred, { tx, nodes: { ready: read.ready, total: read.total } }),
  )
  return 'response' in replaced ? refused(replaced.response) : null
}

async function handlePatch(req: Request, ctx: Ctx) {
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, (await ctx.params).id); if (denied) return denied
  const tenant = await resolveStrictTenant(); if (!tenant.ok) return tenant.response
  const { id } = await ctx.params

  const existing = await getClusterWithCredential(tenant.tenantId, id)
  if (!existing) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })

  const body = await req.json().catch(() => null)

  if (body?.kubeconfig && body?.context) {
    const san = sanitizeKubeconfig(body.kubeconfig, body.context, { allowInsecure: !!body.allowInsecure })
    if (!san.ok) {
      // Written here, with no detail: left to the wrapper, the row would keep the request body, the kubeconfig in it.
      await audit({ action: 'update', category: 'k8s', resourceType: 'kubernetesCluster', resourceId: id, resourceName: existing.row.name, status: 'failure', details: { error: 'kubeconfig_refused' } })
      return NextResponse.json({ rejections: san.rejections, error: san.error }, { status: 400 })
    }
    const replaced = await replaceUnderQuota(tenant.tenantId, id, existing.row, san.value!, body.name ?? existing.row.name)
    if (replaced) return replaced
    await invalidateClient(id)
    await audit({ action: 'update', category: 'k8s', resourceType: 'kubernetesCluster', resourceId: id, resourceName: body.name ?? existing.row.name, status: 'success' })
  }

  const meta: { name?: string; proxmoxConnectionId?: string | null } = {}
  if (body?.name !== undefined) {
    const name = clusterDisplayName(body.name)
    if (name === null) return NextResponse.json({ error: 'invalid_name' }, { status: 400 })
    meta.name = name
  }
  if (body?.proxmoxConnectionId !== undefined && body.proxmoxConnectionId !== existing.row.proxmoxConnectionId) {
    // A deployed cluster keeps the connection its deployment recorded: the VM
    // rights of its worker changes and of its deletion are checked on it.
    if (existing.row.source === 'deployed') return NextResponse.json({ error: 'deployed_connection' }, { status: 409 })
    const link = await linkableConnection(tenant.tenantId, body.proxmoxConnectionId)
    if (!link.ok) return NextResponse.json({ error: 'invalid_connection' }, { status: 400 })
    meta.proxmoxConnectionId = link.id
  }
  if (Object.keys(meta).length) await updateMeta(tenant.tenantId, id, meta)
  return NextResponse.json({ ok: true }, { status: 200 })
}

/** What the audit keeps of a deletion: the volumes count only with the VMs. */
function deleteDetails(destroyedNodes: boolean, run: { runTornDown?: boolean; runDetached?: boolean }, deleteVolumes: boolean) {
  return { destroyedNodes, ...run, ...(destroyedNodes && deleteVolumes ? { deletedVolumes: true } : {}) }
}

/** The answer of a deletion: what was left in Proxmox, when anything was. */
function deleteBody(leftovers: Leftovers) {
  return { ok: true, ...(leftovers.items.length ? { leftovers } : {}) }
}

async function handleDelete(req: Request, ctx: Ctx) {
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, (await ctx.params).id); if (denied) return denied
  const tenant = await resolveStrictTenant(); if (!tenant.ok) return tenant.response
  const { id } = await ctx.params

  const existing = await getClusterWithCredential(tenant.tenantId, id)
  if (!existing) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })

  // ?destroyNodes=true also destroys the Proxmox VMs of a cluster ProxCenter
  // deployed, before removing the registry entry. It asks for the permission
  // that created them; an imported cluster has no such VMs and ignores it.
  const destroyNodes = new URL(req.url).searchParams.get('destroyNodes') === 'true'
  const destroyingVms = destroyNodes && existing.row.source === 'deployed'
  // ?deleteVolumes=true also deletes the volumes the Proxmox CSI driver made:
  // they belong to VMID 9999 and survive the node VMs. Read before the VMs go.
  const deleteVolumes = new URL(req.url).searchParams.get('deleteVolumes') === 'true'
  const volumes = await clusterCsiVolumes(tenant.tenantId, id, destroyingVms)
  if (destroyingVms) {
    const refused = await requireK8sProvision(); if (refused) return refused
    // vm.delete on every Proxmox connection the cluster's VMs live on.
    const connections = [...new Set((await getNodeMapping(tenant.tenantId, id)).map(n => n.connectionId))]
    const refusal = (await Promise.all(connections.map(c => requireProvisionTarget(tenant.tenantId, c, 'delete')))).find(r => r !== null)
    if (refusal) return refusal
    const outcome = await destroyClusterNodes(tenant.tenantId, id, existing.row.name)
    if (!outcome.allOk) {
      // The cluster row and its node mapping stay, so the destroy can be retried.
      await audit({ action: 'delete', category: 'k8s', resourceType: 'kubernetesCluster', resourceId: id, resourceName: existing.row.name, status: 'failure', details: { error: 'node destruction failed', results: outcome.results } })
      return NextResponse.json({ error: 'node destruction failed', results: outcome.results }, { status: 409 })
    }
  }

  // The bricks' Proxmox leftovers (CSI identity, volumes): never a reason to
  // keep the cluster, listed with the commands that remove them.
  const leftovers: Leftovers = await cleanupClusterInfra({ tenantId: tenant.tenantId, clusterId: id, destroyedVms: destroyingVms, deleteVolumes, volumes })
    .catch(() => ({ items: ['cleanup_failed'], commands: [] }))

  // Always drop the node-mapping rows: kubernetes_cluster_nodes has no FK
  // cascade from the cluster row, so skipping this orphans them.
  // A cluster that keeps running: the users' ServiceAccounts are taken out before it is forgotten.
  if (!destroyingVms) await clusterClosed(id, 'cluster removed')
  const relayLeft = await relayClusterRemoved(tenant.tenantId, id, !destroyingVms)
  if (relayLeft) {
    leftovers.items.push(...relayLeft.items)
    leftovers.clusterCommands = [...(leftovers.clusterCommands ?? []), ...relayLeft.clusterCommands]
  }
  await deleteClusterNodes(id)
  // The assignments naming the cluster or one of its projects would name nothing.
  await deleteClusterAssignments(tenant.tenantId, id)
  await deleteCluster(tenant.tenantId, id)
  // The DRS rules of a deployed cluster go with it.
  if (existing.row.source === 'deployed') {
    await removeClusterRules(id).catch((e: unknown) => console.error('[k8s-drs] the DRS rules of cluster %s were not removed:', id, e instanceof Error ? e.message : 'unknown error'))
  }
  await invalidateClient(id)
  // The VMs are gone: let the orchestrator tear down the run that deployed
  // them, which also removes its working files (the VMs' SSH key, the join
  // tokens) and its state. Best effort: the cluster is already deleted.
  // VMs kept: ProxCenter no longer manages those nodes, the orchestrator
  // stops counting the run against the K8S node quota (registering it again
  // counts them anew). Best effort too: said in the audit when it failed.
  const run: { runTornDown?: boolean; runDetached?: boolean } = {}
  if (existing.row.provisioningRunId) {
    if (destroyingVms) run.runTornDown = (await destroyProvisionRun(existing.row.provisioningRunId)).ok
    else run.runDetached = (await detachProvisionRun(existing.row.provisioningRunId)).ok
  }
  await audit({ action: 'delete', category: 'k8s', resourceType: 'kubernetesCluster', resourceId: id, resourceName: existing.row.name, status: 'success', details: deleteDetails(destroyingVms, run, deleteVolumes) })
  return NextResponse.json(deleteBody(leftovers), { status: 200 })
}

export const PATCH = withAudit({ category: 'k8s', resourceType: 'kubernetesCluster', resourceParam: 'id' }, handlePatch)

export const DELETE = withAudit({ category: 'k8s', resourceType: 'kubernetesCluster', resourceParam: 'id' }, withPublicApiGuard("k8s-cluster-delete", handleDelete))

export const GET = withPublicApiGuard("k8s-cluster-get", handleGet)

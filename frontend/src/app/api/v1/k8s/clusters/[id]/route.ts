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
import { fetchHealth, invalidateClient } from '@/lib/k8s/orchestrator'
import { destroyClusterNodes } from '@/lib/k8s/server/destroyClusterNodes'
import { requireK8sProvision } from '@/lib/k8s/requireK8sProvision'
import { requireProvisionTarget } from '@/lib/k8s/provisionAccess'
import { destroyProvisionRun } from '@/lib/k8s/provisionOrchestrator'
import { removeClusterRules } from '@/lib/k8s/infra/drsRules'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { cleanupClusterInfra, clusterCsiVolumes, type Leftovers } from '@/lib/k8s/infra/cleanup'
import { clusterClosed } from '@/lib/k8s/userAccess/hooks'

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

async function handlePatch(req: Request, ctx: Ctx) {
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, (await ctx.params).id); if (denied) return denied
  const tenant = await resolveStrictTenant(); if (!tenant.ok) return tenant.response
  const { id } = await ctx.params

  const existing = await getClusterWithCredential(tenant.tenantId, id)
  if (!existing) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })

  const body = await req.json().catch(() => null)

  if (body?.kubeconfig && body?.context) {
    const san = sanitizeKubeconfig(body.kubeconfig, body.context, { allowInsecure: !!body.allowInsecure })
    if (!san.ok) return NextResponse.json({ rejections: san.rejections, error: san.error }, { status: 400 })
    await replaceCredential(tenant.tenantId, id, san.value!)
    await invalidateClient(id)
    await audit({ action: 'update', category: 'k8s', resourceType: 'kubernetesCluster', resourceId: id, resourceName: body.name ?? existing.row.name, status: 'success' })
  }

  if (body?.name !== undefined || body?.proxmoxConnectionId !== undefined) {
    await updateMeta(tenant.tenantId, id, { name: body.name, proxmoxConnectionId: body.proxmoxConnectionId })
  }
  return NextResponse.json({ ok: true }, { status: 200 })
}

/** What the audit keeps of a deletion: the volumes count only with the VMs. */
function deleteDetails(destroyedNodes: boolean, runTornDown: boolean | undefined, deleteVolumes: boolean) {
  return { destroyedNodes, runTornDown, ...(destroyedNodes && deleteVolumes ? { deletedVolumes: true } : {}) }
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
  await deleteClusterNodes(id)
  // The assignments naming the cluster or one of its projects would name nothing.
  await deleteClusterAssignments(tenant.tenantId, id)
  await deleteCluster(tenant.tenantId, id)
  // The DRS rules of a deployed cluster go with it.
  if (existing.row.source === 'deployed') {
    await removeClusterRules(id).catch((e: unknown) => console.error(`[k8s-drs] the DRS rules of cluster ${id} were not removed:`, e instanceof Error ? e.message : 'unknown error'))
  }
  await invalidateClient(id)
  // The VMs are gone: let the orchestrator tear down the run that deployed
  // them, which also removes its working files (the VMs' SSH key, the join
  // tokens) and its state. Best effort: the cluster is already deleted.
  let runTornDown: boolean | undefined
  if (destroyingVms && existing.row.provisioningRunId) {
    runTornDown = (await destroyProvisionRun(existing.row.provisioningRunId)).ok
  }
  await audit({ action: 'delete', category: 'k8s', resourceType: 'kubernetesCluster', resourceId: id, resourceName: existing.row.name, status: 'success', details: deleteDetails(destroyingVms, runTornDown, deleteVolumes) })
  return NextResponse.json(deleteBody(leftovers), { status: 200 })
}

export const PATCH = withAudit({ category: 'k8s', resourceType: 'kubernetesCluster', resourceParam: 'id' }, handlePatch)

export const DELETE = withAudit({ category: 'k8s', resourceType: 'kubernetesCluster', resourceParam: 'id' }, withPublicApiGuard("k8s-cluster-delete", handleDelete))

export const GET = withPublicApiGuard("k8s-cluster-get", handleGet)

export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { requireK8sProvision } from '@/lib/k8s/requireK8sProvision'
import { requireProvisionTarget } from '@/lib/k8s/provisionAccess'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { syncNodeMapping } from '@/lib/k8s/repository'
import { deployedCluster, type DeployedCluster } from '@/lib/k8s/deployedCluster'
import { getProvisionRun, getProvisionLogs, changeWorkers, type RunStatus, type WorkerLayout } from '@/lib/k8s/provisionOrchestrator'
import { readUpgrade, type UpgradeProgress } from '@/lib/k8s/upgradeProgress'
import { orchestratorFailure, failureBody } from '@/lib/k8s/provision/orchestratorStatus'
import { quotaResponseForCaller } from '@/lib/k8s/license/audience'
import { nodeCordonState, removeNodeObject } from '@/lib/k8s/orchestrator'
import { checkNodeVms } from '@/lib/k8s/server/destroyClusterNodes'
import { planWorkers, type NewWorker } from '@/lib/k8s/workers'
import { MIN_CORES, MIN_MEMORY, MIN_DISK } from '@/lib/k8s/provision/types'
import { checkSnippetStorage } from '@/lib/k8s/provision/snippetStorage'
import { takenVmids } from '@/lib/k8s/provision/vmidCheck'
import { rulesInputFromLayout, syncClusterRulesQuietly } from '@/lib/k8s/infra/drsRules'
import { getBricks } from '@/lib/k8s/infra/repo'
import { parseMetallbRange } from '@/lib/k8s/infra/bricks'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

/** Enough log lines for an upgrade of a large cluster: about three per node. */
const UPGRADE_LOG_LINES = 300

/**
 * Node by node, the run's last upgrade (running, failed or done): its details
 * stay readable once it ends. null for another operation or when its log
 * cannot be read.
 */
async function upgradeOf(run: RunStatus): Promise<UpgradeProgress | null> {
  if (run.phase !== 'upgrade') return null
  const logs = await getProvisionLogs(run.id, UPGRADE_LOG_LINES)
  if (!logs.ok || !logs.value) return null
  return readUpgrade(logs.value.logs, run.layout ?? null, run.status !== 'scaling' && !!run.error)
}

/** The MetalLB pool of the cluster: a new worker must not take one of its addresses. */
async function reservedRanges(tenantId: string, clusterId: string): Promise<{ first: string; last: string }[]> {
  const metallb = (await getBricks(tenantId, clusterId).catch(() => [])).find(b => b.brick === 'metallb')
  const range = typeof metallb?.options?.range === 'string' ? parseMetallbRange(metallb.options.range) : null
  return range?.ok ? [{ first: range.first, last: range.last }] : []
}

/** The run of a deployed cluster: where a worker change stands, and the layout. */
async function handleGet(_req: Request, ctx: Ctx) {
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_VIEW, (await ctx.params).id); if (denied) return denied
  const tenant = await resolveStrictTenant(); if (!tenant.ok) return tenant.response
  const { id } = await ctx.params
  const cluster = await deployedCluster(tenant.tenantId, id)
  if (cluster instanceof Response) return cluster

  const r = await getProvisionRun(cluster.runId)
  if (!r.ok) {
    const failure = orchestratorFailure(r.error)
    return NextResponse.json(failureBody(failure), { status: failure.status })
  }
  const { run, outputs } = r.value!
  // Once a change has landed, the node mapping follows the deployed nodes
  // (a later deletion destroys exactly the VMs that exist), and the node
  // objects of removed workers go: their VM is destroyed, so their kubelet
  // can no longer bring them back.
  if (run.status === 'completed' && outputs?.nodes?.length) {
    const gone = await syncNodeMapping(id, outputs.nodes.map(n => ({ name: n.name, vmid: n.vmid, connectionId: cluster.connectionId })))
    for (const nodeName of gone) {
      const removed = await removeNodeObject({ clusterId: id, credentialVersion: cluster.row.credentialVersion, cred: cluster.credential, nodeName })
      await audit({ action: 'delete', category: 'k8s', resourceType: 'kubernetesNode', resourceId: `${id}/${nodeName}`, resourceName: nodeName, status: removed.ok ? 'success' : 'failure', details: { reason: 'worker removed', error: removed.error } })
    }
    // The DRS rules follow the workers added or removed.
    if (run.layout) await syncClusterRulesQuietly(rulesInputFromLayout(id, run.clusterName || cluster.row.name, cluster.connectionId, run.layout))
  }
  return NextResponse.json({
    status: run.status,
    phase: run.phase,
    progress: run.progress,
    error: run.error ?? null,
    layout: run.layout ? { ...run.layout, reservedRanges: await reservedRanges(tenant.tenantId, id) } : null,
    upgrade: await upgradeOf(run),
  })
}

/** Upper bounds of a worker's own sizing: a typo, not a VM, beyond them. */
const MAX_CORES = 512
const MAX_MEMORY = 4 * 1024 * 1024
const MAX_DISK = 64 * 1024

/** A Proxmox host name, as the orchestrator accepts it. */
const PVE_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/

/** An optional size: undefined when absent, null when out of [min, max]. */
function readSize(v: unknown, min: number, max: number): number | undefined | null {
  if (v === undefined) return undefined
  return Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? (v as number) : null
}

function readAddition(a: any): NewWorker | null {
  if (typeof a?.ip !== 'string' || !/^\d{1,3}(\.\d{1,3}){3}$/.test(a.ip)) return null
  if (!Number.isInteger(a?.vmid) || a.vmid < 100 || a.vmid > 999_999_999) return null
  const cores = readSize(a.cores, MIN_CORES, MAX_CORES)
  const memory = readSize(a.memory, MIN_MEMORY, MAX_MEMORY)
  const disk = readSize(a.disk, MIN_DISK, MAX_DISK)
  if (cores === null || memory === null || disk === null) return null
  if (a.pveNode !== undefined && (typeof a.pveNode !== 'string' || !PVE_HOST_RE.test(a.pveNode))) return null
  return { ip: a.ip, vmid: a.vmid, cores, memory, disk, ...(a.pveNode ? { pveNode: a.pveNode } : {}) }
}

function readAdditions(raw: unknown): NewWorker[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) return null
  const out = raw.map(readAddition)
  return out.includes(null) ? null : (out as NewWorker[])
}

function readRemovals(raw: unknown): string[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.some(n => typeof n !== 'string' || n.length === 0 || n.length > 253)) return null
  return [...new Set(raw as string[])]
}

/** The completed run of the cluster, when its workers can change now. */
async function changeableRun(runId: string): Promise<(RunStatus & { layout: WorkerLayout }) | Response> {
  const r = await getProvisionRun(runId)
  if (!r.ok) {
    const failure = orchestratorFailure(r.error)
    return NextResponse.json(failureBody(failure), { status: failure.status })
  }
  const { run } = r.value!
  if (run.status !== 'completed' || !run.layout) return NextResponse.json({ error: 'run_not_changeable' }, { status: 409 })
  if (!run.layout.changeable) return NextResponse.json({ error: 'workers_not_changeable' }, { status: 409 })
  return { ...run, layout: run.layout }
}

/** vm.create to add workers, vm.delete to remove some, on the cluster's connection. */
async function requireVmRights(tenantId: string, connectionId: string, adding: boolean, removing: boolean): Promise<Response | null> {
  if (adding) {
    const target = await requireProvisionTarget(tenantId, connectionId, 'create'); if (target) return target
  }
  if (removing) return requireProvisionTarget(tenantId, connectionId, 'delete')
  return null
}

/**
 * Why the workers to remove cannot go, or null. OpenTofu destroys by VMID, so
 * each VM must still be the worker deployed; and the node must be cordoned
 * (drained by the interface first): a worker still taking pods is refused
 * rather than cut off with them.
 */
async function removalRefusal(id: string, tenantId: string, cluster: DeployedCluster, workers: { name: string; vmid: number }[], remove: string[], clusterName: string): Promise<Response | null> {
  const vmid = new Map(workers.map(w => [w.name, w.vmid]))
  const checks = await checkNodeVms(tenantId, remove.map(nodeName => ({ nodeName, connectionId: cluster.connectionId, vmid: vmid.get(nodeName)! })), clusterName)
  const refusals = checks.filter(c => c.refusal !== null)
  if (refusals.length > 0) {
    await audit({ action: 'workers', category: 'k8s', resourceType: 'kubernetesCluster', resourceId: id, resourceName: cluster.row.name, status: 'failure', details: { removed: remove, refusals } })
    return NextResponse.json({ error: 'vm_not_node', results: refusals }, { status: 409 })
  }
  const states = await Promise.all(remove.map(nodeName => nodeCordonState({ clusterId: id, credentialVersion: cluster.row.credentialVersion, cred: cluster.credential, nodeName })))
  const unreadable = states.findIndex(s => !s.ok)
  if (unreadable >= 0) return NextResponse.json({ error: states[unreadable].error, node: remove[unreadable] }, { status: 502 })
  const notCordoned = states.findIndex(s => s.value!.exists && !s.value!.cordoned)
  if (notCordoned >= 0) return NextResponse.json({ error: 'not_cordoned', node: remove[notCordoned] }, { status: 409 })
  return null
}

/** Why the snippet storage cannot take the new workers' cloud-init on their hosts, or null. */
async function newHostSnippetRefusal(layout: WorkerLayout, connectionId: string, added: { pveNode?: string }[]): Promise<Response | null> {
  if (!layout.snippetDatastore) return null
  const hosts = [...new Set(added.map(w => w.pveNode).filter((h): h is string => !!h && h !== layout.pveNode))]
  for (const host of hosts) {
    const verdict = await checkSnippetStorage(connectionId, host, layout.snippetDatastore)
    if (verdict === 'shared') return NextResponse.json({ error: 'snippet_storage_shared' }, { status: 400 })
    if (verdict === 'missing') return NextResponse.json({ error: 'snippet_storage_missing' }, { status: 400 })
  }
  return null
}

/**
 * Adds workers ({ add: [{ ip, vmid, cores?, memory?, disk? }] }) or removes them ({ remove: [name] }).
 * A removed worker must be cordoned (drained by the caller); the orchestrator
 * destroys its VM, and its node object goes once that is done (GET).
 */
async function handlePost(req: Request, ctx: Ctx) {
  const refused = await requireK8sProvision(); if (refused) return refused
  const tenant = await resolveStrictTenant(); if (!tenant.ok) return tenant.response
  const { id } = await ctx.params
  const cluster = await deployedCluster(tenant.tenantId, id)
  if (cluster instanceof Response) return cluster

  const body = await req.json().catch(() => null)
  const add = readAdditions(body?.add)
  const remove = readRemovals(body?.remove)
  if (!add || !remove) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  const rights = await requireVmRights(tenant.tenantId, cluster.connectionId, add.length > 0, remove.length > 0)
  if (rights) return rights

  const run = await changeableRun(cluster.runId)
  if (run instanceof Response) return run

  const clusterName = run.clusterName || cluster.row.name
  const plan = planWorkers(clusterName, run.layout, add, remove)
  if (!plan.ok) return NextResponse.json({ error: plan.error }, { status: 400 })
  if (remove.length > 0) {
    const removal = await removalRefusal(id, tenant.tenantId, cluster, run.layout.workers, remove, clusterName)
    if (removal) return removal
  }

  // Each new VM's cloud-init snippet goes on its own host (none for Talos).
  const snippetRefusal = await newHostSnippetRefusal(run.layout, cluster.connectionId, plan.added)
  if (snippetRefusal) return snippetRefusal

  // A VMID proposed when the dialog opened may have been taken since by
  // another user of the Proxmox cluster: say so before OpenTofu starts.
  if (plan.added.length > 0) {
    const taken = await takenVmids(cluster.connectionId, plan.added.map(w => w.vmid))
    if (taken && taken.length > 0) return NextResponse.json({ error: 'vmid_taken', vmids: taken }, { status: 409 })
  }

  const changed = await changeWorkers(cluster.runId, plan.workers)
  const details = { added: plan.added.map(w => w.name), removed: remove }
  const failure = changed.ok ? null : orchestratorFailure(changed.error)
  await audit({ action: 'workers', category: 'k8s', resourceType: 'kubernetesCluster', resourceId: id, resourceName: cluster.row.name, status: failure ? 'failure' : 'success', details: failure ? { ...details, error: failure.code } : details })
  // A K8S node quota refusal reaches a tenant without the installation's figures.
  if (failure) return quotaResponseForCaller(NextResponse.json(failureBody(failure), { status: failure.status }))
  return NextResponse.json({ status: changed.value!.status, added: plan.added }, { status: 202 })
}

export const POST = withAudit({ category: 'k8s', action: 'workers', resourceType: 'kubernetesCluster', resourceParam: 'id' }, withPublicApiGuard("k8s-cluster-workers", handlePost))

export const GET = withPublicApiGuard("k8s-cluster-workers-get", handleGet)

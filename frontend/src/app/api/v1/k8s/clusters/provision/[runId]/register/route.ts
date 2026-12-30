export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { getPrincipal } from '@/lib/auth/principal'
import { requireK8sProvision } from '@/lib/k8s/requireK8sProvision'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getProvisionRun, recoverProvisionRun } from '@/lib/k8s/provisionOrchestrator'
import { orchestratorFailure, failureBody } from '@/lib/k8s/provision/orchestratorStatus'
import { listKubeconfigContexts, sanitizeKubeconfig } from '@/lib/k8s/kubeconfig'
import { listClusters, createClusterForRun, recordNodeMapping } from '@/lib/k8s/repository'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { installRunBricks } from '@/lib/k8s/infra/runBricks'
import { rulesInputFromLayout, syncClusterRulesQuietly } from '@/lib/k8s/infra/drsRules'
import { actorName } from '@/lib/k8s/infra/actor'
import { refusalCode, runNodesOf, withK8sNodeQuota } from '@/lib/k8s/license/nodeUsage'
import { registerRequested } from '@/lib/k8s/license/count'
import { quotaResponseForCaller } from '@/lib/k8s/license/audience'
import { K8S_RUN_NODES_UNKNOWN } from '@/lib/k8s/license/nodeQuota'

type Ctx = { params: Promise<{ runId: string }> }

/** Audits a registration the K8S add-on refused and answers its refusal (without the figures for a tenant). */
async function quotaRefused(response: Response, clusterName: string): Promise<Response> {
  await audit({ action: 'create', category: 'k8s', resourceType: 'kubernetesCluster', resourceName: clusterName, status: 'failure', details: { error: await refusalCode(response) } })
  return quotaResponseForCaller(response)
}

// Maps the run's distro to the registry's literal union (null when unknown).
function registryDistro(runDistro: unknown): 'k3s' | 'talos' | 'rke2' | 'kubeadm' | null {
  switch (runDistro) {
    case 'k3s': return 'k3s'
    case 'talos': return 'talos'
    case 'rke2': return 'rke2'
    case 'kubeadm': return 'kubeadm'
    default: return null
  }
}

type RunOutputs = NonNullable<NonNullable<Awaited<ReturnType<typeof getProvisionRun>>['value']>['outputs']>

/**
 * The run's outputs with its kubeconfig. The orchestrator holds a
 * deployment's kubeconfig in memory only: after a restart it reads it again
 * from the cluster. A failure is answered (and audited) as a Response.
 */
async function outputsWithKubeconfig(runId: string, outputs: RunOutputs, clusterName: string): Promise<RunOutputs | Response> {
  if (outputs.kubeconfig) return outputs
  const again = await recoverProvisionRun(runId)
  if (again.ok && again.value?.outputs?.kubeconfig) return again.value.outputs
  const failure = again.ok ? { status: 424, code: 'secrets_unavailable' as const } : orchestratorFailure(again.error)
  await audit({ action: 'create', category: 'k8s', resourceType: 'kubernetesCluster', resourceName: clusterName, status: 'failure', details: { error: failure.code } })
  return NextResponse.json(failureBody(failure), { status: failure.status })
}

/**
 * Idempotent registration of a completed provisioning run as a cluster.
 * Everything comes from the run, read server-side from the orchestrator by
 * runId: the cluster name, the Proxmox connection and the secrets
 * (kubeconfig, nodes). Nothing in the request body is used. The clusterId used for recordNodeMapping is
 * always the one createCluster just returned for this tenant, never a
 * client-supplied id.
 */
async function handlePost(_req: Request, ctx: Ctx) {
  const denied = await requireK8sProvision()
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response

  const { runId } = await ctx.params

  // The run is read from the orchestrator (scoped to the caller's tenant):
  // its cluster name, its connection and its nodes are what the cluster is
  // registered under, never values the browser sends.
  const r = await getProvisionRun(runId)
  if (!r.ok) {
    const failure = orchestratorFailure(r.error)
    return NextResponse.json(failureBody(failure), { status: failure.status })
  }
  const clusterName = r.value!.run.clusterName
  const connectionId = r.value!.run.connectionId
  if (typeof clusterName !== 'string' || !clusterName || typeof connectionId !== 'string' || !connectionId) {
    return NextResponse.json({ error: 'run without a cluster name or connection' }, { status: 502 })
  }

  // Idempotency: the cluster already registered for this run. Another
  // cluster under the same name (an imported one, say) is not this one.
  const clusters = await listClusters(tenant.tenantId)
  const existing = clusters.find((c: any) => c.provisioningRunId === runId)
  if (existing) {
    return NextResponse.json({ clusterId: existing.id, alreadyRegistered: true }, { status: 200 })
  }
  if (clusters.some((c: any) => c.name === clusterName)) {
    return NextResponse.json({ error: 'cluster_name_taken' }, { status: 409 })
  }
  if (r.value!.run.status !== 'completed' || !r.value!.outputs) {
    return NextResponse.json({ error: 'run not completed' }, { status: 409 })
  }

  // Map the run's REAL distro (from the orchestrator status DTO) into the
  // registry; never assume talos. Explicit value mapping instead of a type
  // narrow: the repo tsconfig has strict:false where narrowing is
  // unreliable, and createCluster wants the literal union.
  const runDistro = r.value!.run.distro
  const distro = registryDistro(runDistro)
  if (!distro) {
    await audit({ action: 'create', category: 'k8s', resourceType: 'kubernetesCluster', resourceName: clusterName, status: 'failure' })
    return NextResponse.json({ error: 'unsupported or missing distro on the provisioning run' }, { status: 422 })
  }

  const outputs = await outputsWithKubeconfig(runId, r.value!.outputs, clusterName)
  if (outputs instanceof Response) return outputs
  const { kubeconfig, nodes } = outputs

  // The K8S add-on counts the nodes: a run without nodes to count is not registered blind.
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return quotaRefused(NextResponse.json({ error: K8S_RUN_NODES_UNKNOWN }, { status: 422 }), clusterName)
  }

  const ctxs = listKubeconfigContexts(kubeconfig)
  if (!ctxs.ok || !ctxs.value?.length) {
    await audit({ action: 'create', category: 'k8s', resourceType: 'kubernetesCluster', resourceName: clusterName, status: 'failure' })
    return NextResponse.json({ error: ctxs.error ?? 'no contexts' }, { status: 400 })
  }

  // Provisioned kubeconfigs (Talos and k3s) carry a single context.
  const san = sanitizeKubeconfig(kubeconfig, ctxs.value[0])
  if (!san.ok) {
    await audit({ action: 'create', category: 'k8s', resourceType: 'kubernetesCluster', resourceName: clusterName, status: 'failure' })
    return NextResponse.json({ error: san.error, rejections: san.rejections }, { status: 400 })
  }

  // The user a session acts as; for an API token, the account whose rights
  // bound it (its service account or its creator).
  const who = await getPrincipal()
  const createdBy: string | null = who.principal?.userId ?? who.principal?.creatorUserId ?? null

  // The run is already counted by the orchestrator until it is registered:
  // registering it adds only the nodes found beyond the run's, counted and
  // written in one transaction under the orchestrator's lock, where a
  // concurrent registration of the same run is found instead of doubled.
  const created = await withK8sNodeQuota(
    async tx => registerRequested(nodes.length, await runNodesOf(tx, runId)),
    tx => createClusterForRun(tenant.tenantId, {
      name: clusterName,
      distro,
      source: 'deployed',
      cred: san.value!,
      proxmoxConnectionId: connectionId,
      provisioningRunId: runId,
      createdBy,
    }, tx),
  )
  if ('response' in created) return quotaRefused(created.response, clusterName)
  if (!created.value.created) return NextResponse.json({ clusterId: created.value.id, alreadyRegistered: true }, { status: 200 })
  const clusterId = created.value.id

  await recordNodeMapping(clusterId, nodes.map(n => ({ name: n.name, vmid: n.vmid, connectionId })))

  // The bricks ticked in the wizard start now, on the server. A brick that
  // cannot start is marked failed on the cluster's card; the cluster is
  // registered whatever happens to them.
  const bricks = await installRunBricks(tenant.tenantId, clusterId, runId, await actorName()).catch((e: unknown) => {
    console.error(`[k8s-bricks] the bricks of cluster ${clusterId} did not start:`, e instanceof Error ? e.message : 'unknown error')
    return { started: [], failed: [] }
  })

  // The DRS keeps the control-plane VMs on distinct hosts and spreads the workers.
  const layout = r.value!.run.layout
  if (layout) await syncClusterRulesQuietly(rulesInputFromLayout(clusterId, clusterName, connectionId, layout))

  await audit({
    action: 'create',
    category: 'k8s',
    resourceType: 'kubernetesCluster',
    resourceId: clusterId,
    resourceName: clusterName,
    status: 'success',
  })

  return NextResponse.json({ clusterId, ...(bricks.started.length || bricks.failed.length ? { bricks } : {}) }, { status: 201 })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesCluster' }, withPublicApiGuard("k8s-provision-register", handlePost))

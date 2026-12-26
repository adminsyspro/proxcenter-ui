export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { requireK8sProvision } from '@/lib/k8s/requireK8sProvision'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { requireProvisionTarget } from '@/lib/k8s/provisionAccess'
import { listClusters } from '@/lib/k8s/repository'
import { startProvision, type ProvisionRequest } from '@/lib/k8s/provisionOrchestrator'
import { requestHosts } from '@/lib/k8s/provision/placement'
import { checkSnippetStorage } from '@/lib/k8s/provision/snippetStorage'
import { takenVmids } from '@/lib/k8s/provision/vmidCheck'
import { orchestratorFailure, failureBody } from '@/lib/k8s/provision/orchestratorStatus'
import { quotaResponseForCaller } from '@/lib/k8s/license/audience'
import { K8S_PROVISION } from '@/lib/orchestrator/bodyShapes'
import { readKnownFields } from '@/lib/orchestrator/requestBody'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { parseDeployBricks, type DeployBricks } from '@/lib/k8s/infra/deployBricks'
import { recordRunBricks } from '@/lib/k8s/infra/repo'
import { actorName } from '@/lib/k8s/infra/actor'
import { PERMISSIONS, checkPermission } from '@/lib/rbac'

/**
 * Why the deployment cannot take its bricks, before any VM exists: a brick
 * that does not hold (400), or the CSI driver, which makes a Proxmox identity
 * with the connection's account, without connection.manage on it (403).
 */
async function bricksRefused(deploy: DeployBricks, connectionId: string): Promise<Response | null> {
  if (!deploy.ok) {
    return NextResponse.json({ error: deploy.error, ...(deploy.reason ? { reason: deploy.reason } : {}), ...(deploy.address ? { address: deploy.address } : {}) }, { status: 400 })
  }
  if (!(deploy.bricks ?? []).some(b => b.brick === 'csi')) return null
  const denied = await checkPermission(PERMISSIONS.CONNECTION_MANAGE, 'connection', connectionId)
  return denied ? NextResponse.json({ error: 'connection_manage_required' }, { status: 403 }) : null
}

/** Keeps the bricks by run, to install once the cluster is registered. */
async function recordDeployBricks(tenantId: string, runId: string, bricks: NonNullable<Extract<DeployBricks, { ok: true }>['bricks']>) {
  if (bricks.length) await recordRunBricks(tenantId, runId, bricks, await actorName())
}

async function handlePost(req: Request) {
  const denied = await requireK8sProvision()
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response

  const read = readKnownFields((await req.json().catch(() => null)) ?? {}, K8S_PROVISION)
  if ('response' in read) return read.response
  const { body } = read
  const clusterName: string = body?.clusterName
  const connectionId: string = body?.connectionId
  const controlPlane = body?.controlPlane
  if (
    typeof clusterName !== 'string' || !clusterName ||
    typeof connectionId !== 'string' || !connectionId ||
    !Array.isArray(controlPlane) || controlPlane.length === 0
  ) {
    return NextResponse.json({ error: 'clusterName, connectionId, controlPlane required' }, { status: 400 })
  }

  const target = await requireProvisionTarget(tenant.tenantId, connectionId, 'create')
  if (target) return target

  // The cluster is registered under this name once deployed: refuse now
  // rather than after the VMs are built.
  if ((await listClusters(tenant.tenantId)).some((c: any) => c.name === clusterName)) {
    return NextResponse.json({ error: 'cluster_name_taken' }, { status: 409 })
  }

  const distro: string = body?.distro
  // Only distros the wizard can provision today (each has a backend module).
  if (distro !== 'talos' && distro !== 'k3s' && distro !== 'rke2' && distro !== 'kubeadm') {
    return NextResponse.json({ error: 'distro must be "talos", "k3s", "rke2", or "kubeadm"' }, { status: 400 })
  }

  // The snippets carry the join tokens: a shared storage would expose them.
  // Unreachable Proxmox is left to the deployment, which fails on its own.
  if (distro !== 'talos' && typeof body?.snippetDatastore === 'string' && body.snippetDatastore) {
    // Each VM's snippet goes on its own host: the storage is checked on every one.
    for (const host of requestHosts(body)) {
      const verdict = await checkSnippetStorage(connectionId, host, body.snippetDatastore)
      if (verdict === 'shared') return NextResponse.json({ error: 'snippet_storage_shared' }, { status: 400 })
      if (verdict === 'missing') return NextResponse.json({ error: 'snippet_storage_missing' }, { status: 400 })
    }
  }

  // A VMID free when the wizard proposed it may have been taken since by
  // another user of the Proxmox cluster: say so before any VM is created.
  const vmids = [...(Array.isArray(body?.controlPlane) ? body.controlPlane : []), ...(Array.isArray(body?.workers) ? body.workers : [])]
    .map((n: { vmid?: unknown }) => Number(n?.vmid))
    .filter((v: number) => Number.isInteger(v) && v > 0)
  const taken = await takenVmids(connectionId, vmids)
  if (taken && taken.length > 0) return NextResponse.json({ error: 'vmid_taken', vmids: taken }, { status: 409 })

  // The infrastructure bricks ticked in the wizard: checked now (a MetalLB
  // range that would break the network is refused before any VM exists),
  // kept by run, installed once the cluster is registered.
  const deploy = parseDeployBricks(body)
  const refused = await bricksRefused(deploy, connectionId)
  if (refused) return refused
  const { bricks: _bricks, ...fields } = body
  const request = { ...fields, ...deploy.flags } as ProvisionRequest

  // One key per click of Deploy, sent by the wizard: a retry of the same
  // request (double click, reload) finds its run instead of starting another.
  const sent = req.headers.get('X-Idempotency-Key')
  const idempotencyKey = sent && /^[A-Za-z0-9-]{8,64}$/.test(sent) ? sent : crypto.randomUUID()

  const r = await startProvision(request, idempotencyKey)

  await audit({
    action: 'provision',
    category: 'k8s',
    resourceType: 'kubernetesCluster',
    resourceName: clusterName,
    status: r.ok ? 'success' : 'failure',
  })

  if (!r.ok) {
    const failure = orchestratorFailure(r.error)
    // A K8S node quota refusal reaches a tenant without the installation's figures.
    return quotaResponseForCaller(NextResponse.json(failureBody(failure), { status: failure.status }))
  }

  await recordDeployBricks(tenant.tenantId, r.value!.runId, deploy.bricks ?? [])

  return NextResponse.json({ runId: r.value!.runId, status: r.value!.status }, { status: 202 })
}

export const POST = withAudit({ category: 'k8s', action: 'provision', resourceType: 'kubernetesCluster', resourceNameBodyField: 'clusterName' }, withPublicApiGuard("k8s-provision-create", handlePost))

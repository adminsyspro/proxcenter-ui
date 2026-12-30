// POST /api/v1/k8s/clusters/[id]/infra/sync (k8s.manage, audited)
// Keeps the CSI driver in step with the node VMs: the topology labels after
// a VM moved, the ACLs after workers were added or removed. For an identity
// made by hand, the ACL commands come back instead. A VM is granted only when
// the deployment recorded it as a node (see below): the rights go to the
// driver's Proxmox token, whose secret the cluster holds.
export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster } from '@/lib/k8s/helm/routeAccess'
import { withAudit } from '@/lib/audit/withAudit'
import { resolveNodeVms } from '@/lib/k8s/server/nodeVms'
import { getConnectionById } from '@/lib/connections/getConnection'
import { detectInfra } from '@/lib/k8s/infra/detect'
import { regionOf } from '@/lib/k8s/infra/install'
import { syncTopologyLabels } from '@/lib/k8s/infra/labels'
import { csiIdentityCommands, syncCsiAcl } from '@/lib/k8s/infra/pveIdentity'
import { getBricks, getCsiIdentity, saveCsiIdentity } from '@/lib/k8s/infra/repo'

type Ctx = { params: Promise<{ id: string }> }

async function handlePost(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_MANAGE)
  if (!access.ok) return access.response
  const identity = await getCsiIdentity(access.tenantId, id)
  if (!identity) return NextResponse.json({ error: 'not_installed' }, { status: 404 })
  let nodes: string[]
  try {
    nodes = (await detectInfra(access.input, await getBricks(access.tenantId, id))).nodes.map(n => n.name)
  } catch {
    return NextResponse.json({ error: 'unreachable' }, { status: 502 })
  }
  const resolved = (await resolveNodeVms(access.tenantId, id, nodes)).nodes
  const onConnection = resolved.filter(l => l.connectionId === identity.connectionId && l.vmid)
  // A node name is cluster data: whoever manages the cluster can create a Node
  // named like any VM it may view. Only a VM the deployment recorded, or one
  // the driver already holds, is granted here; a VM found by its name alone
  // comes back as a command, for an administrator who checked the node.
  const held = new Set(identity.vmids)
  const links = onConnection.filter(l => l.link === 'recorded' || held.has(l.vmid!))
  const unverified = onConnection.filter(l => !links.includes(l)).map(l => ({ node: l.node, vmid: l.vmid! }))
  // A node not resolved now (connection down, no vm.view, ambiguous name) is not a node gone:
  // while one is, nothing is revoked, only added.
  const unresolved = resolved.filter(l => !(l.connectionId === identity.connectionId && l.vmid)).map(l => l.node)
  const found = links.map(l => l.vmid!)
  const vmids = unresolved.length || unverified.length ? [...new Set([...identity.vmids, ...found])] : found
  const conn = await getConnectionById(identity.connectionId, access.tenantId)
  const labels = await syncTopologyLabels(access.input, await regionOf(conn), links.map(l => ({ node: l.node, pveNode: l.pveNode })))
  const next = { storages: identity.storages, vmids }
  const byHand = unverified.length ? csiIdentityCommands({ ...identity, storages: [], vmids: unverified.map(u => u.vmid) }, 'acl') : []
  const extra = { ...(unresolved.length ? { unresolved } : {}), ...(unverified.length ? { unverified } : {}) }
  if (!identity.managed) return NextResponse.json({ labels, acl: { commands: [...csiIdentityCommands({ ...identity, ...next }, 'acl'), ...byHand] }, ...extra })
  const acl = await syncCsiAcl(conn, identity, next)
  if (!acl.ok) return NextResponse.json({ labels, acl: { missing: acl.missing, commands: [...acl.commands, ...byHand] }, ...extra }, { status: 403 })
  await saveCsiIdentity(access.tenantId, id, acl.identity)
  return NextResponse.json({ labels, acl: { added: acl.added, removed: acl.removed, ...(byHand.length ? { commands: byHand } : {}) }, ...extra })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesInfraBrick', resourceParam: 'id', action: 'update' }, handlePost)

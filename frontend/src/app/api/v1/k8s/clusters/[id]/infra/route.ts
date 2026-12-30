// /api/v1/k8s/clusters/[id]/infra
// The infrastructure bricks of a cluster (Proxmox CSI, MetalLB, Kyverno): GET (k8s.view)
// reads their state, what the cluster already has, the CSI identity without
// its token and whether its ACLs follow the node VMs; POST installs a brick,
// DELETE removes one (k8s.manage, audited). The chart installs in the
// orchestrator in the background: POST answers 202 with its operation.
export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS, checkPermission } from '@/lib/rbac'
import { requireHelmCluster } from '@/lib/k8s/helm/routeAccess'
import { withAudit } from '@/lib/audit/withAudit'
import { getHelmOperation, listHelmBricks, startHelmUninstall } from '@/lib/k8s/helm/actions'
import { getTenantInfrastructureScope } from '@/lib/tenant/infraScope'
import { resolveNodeVms } from '@/lib/k8s/server/nodeVms'
import { BRICKS, BRICK_NAMESPACE, BRICK_RELEASE, ORCHESTRATOR_BRICK, type BrickId } from '@/lib/k8s/infra/bricks'
import { detectInfra, type InfraDetection } from '@/lib/k8s/infra/detect'
import { refreshBrickStatus, startBrickInstall, type CsiOptions, type MetallbOptions } from '@/lib/k8s/infra/install'
import { getBricks, getCsiIdentity, setBrickStatus } from '@/lib/k8s/infra/repo'
import { finishUninstall } from '@/lib/k8s/infra/uninstall'
import { PVE_STORAGE, PVE_TOKEN_ID } from '@/lib/k8s/infra/pveWords'
import { isNamespaceName, isRegistry } from '@/lib/k8s/policies/catalog'
import { removeOurPolicies } from '@/lib/k8s/policies/cluster'
import { restorePolicies } from '@/lib/k8s/policies/settings'
import type { KyvernoOptions } from '@/lib/k8s/policies/engine'
import { actorName, contextOf, identityView } from './shared'

type Ctx = { params: Promise<{ id: string }> }

const AUDIT = { category: 'k8s', resourceType: 'kubernetesInfraBrick', resourceParam: 'id' } as const
// Both end in the pveum commands shown to an administrator: Proxmox identifiers only.
const STORAGE_ID = PVE_STORAGE
const TOKEN_ID = PVE_TOKEN_ID

const sameSet = (a: number[], b: number[]) => a.length === b.length && a.every(x => b.includes(x))

/** A node whose VM moved to another Proxmox node keeps its old zone until a sync. */
function zoneDrift(d: InfraDetection, links: { node: string; pveNode?: string }[]): boolean {
  return d.nodes.some(n => {
    const pveNode = links.find(l => l.node === n.name)?.pveNode
    return !!pveNode && n.zone !== pveNode
  })
}

function subnetHint(d: InfraDetection | null): string | null {
  const ip = d?.nodes.find(n => n.internalIP)?.internalIP
  const m = ip ? /^(\d+\.\d+\.\d+)\.\d+$/.exec(ip) : null
  return m ? `${m[1]}.0/24` : null
}

async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const rows = (await Promise.all((await getBricks(access.tenantId, id)).map(r => refreshBrickStatus(access.tenantId, id, r, access.input)))).filter((r): r is NonNullable<typeof r> => r !== null)
  let detection: InfraDetection | null = null
  let detectionError: string | undefined
  try {
    detection = await detectInfra(access.input, rows)
  } catch {
    detectionError = 'unreachable'
  }
  const [scope, identity, orchestrator] = await Promise.all([getTenantInfrastructureScope(access.tenantId), getCsiIdentity(access.tenantId, id), listHelmBricks()])
  const links = detection ? (await resolveNodeVms(access.tenantId, id, detection.nodes.map(n => n.name))).nodes : []
  const connections = [...new Set(links.filter(l => l.connectionId).map(l => l.connectionId!))]
  const vmids = links.filter(l => l.vmid).map(l => l.vmid!)
  const versions = Object.fromEntries(BRICKS.filter(b => orchestrator[ORCHESTRATOR_BRICK[b]]).map(b => [b, orchestrator[ORCHESTRATOR_BRICK[b]]]))
  return NextResponse.json({
    bricks: rows.map(r => ({ brick: r.brick, status: r.status, version: r.version ?? null, error: r.error ?? null, options: r.options, updatedBy: r.updatedBy, updatedAt: r.updatedAt })),
    detection,
    ...(detectionError ? { detectionError } : {}),
    identity: identityView(identity),
    eligibility: {
      vdcTenant: scope.kind === 'iaas',
      connectionId: connections.length === 1 ? connections[0] : null,
      unlinked: links.filter(l => l.link === 'none').map(l => l.node),
      severalConnections: connections.length > 1,
    },
    versions,
    drift: identity && detection ? { acl: !sameSet(identity.vmids, vmids), labels: zoneDrift(detection, links) } : null,
    subnetHint: subnetHint(detection),
  })
}

function csiOptions(o: any): CsiOptions | null {
  if (!Array.isArray(o?.storages) || !o.storages.every((s: unknown) => typeof s === 'string' && STORAGE_ID.test(s))) return null
  const out: CsiOptions = { storages: o.storages }
  if (o.defaultStorage !== undefined) {
    if (typeof o.defaultStorage !== 'string' || !o.storages.includes(o.defaultStorage)) return null
    out.defaultStorage = o.defaultStorage
  }
  if (o.makeDefault === true) out.makeDefault = true
  if (o.pastedToken !== undefined) {
    const t = o.pastedToken
    if (typeof t?.tokenId !== 'string' || !TOKEN_ID.test(t.tokenId) || typeof t?.secret !== 'string' || !t.secret || t.secret.length > 200) return null
    out.pastedToken = { tokenId: t.tokenId, secret: t.secret }
  }
  return out
}

function metallbOptions(o: any): MetallbOptions | null {
  if (typeof o?.range !== 'string' || typeof o?.cidr !== 'string' || o.range.length > 100 || o.cidr.length > 40) return null
  if (o.gateway !== undefined && typeof o.gateway !== 'string') return null
  return { range: o.range, cidr: o.cidr, ...(o.gateway ? { gateway: o.gateway } : {}) }
}

const MAX_EXCLUDED = 50

function kyvernoOptions(o: any): KyvernoOptions | null {
  if (o?.replicas !== 1 && o?.replicas !== 3) return null
  if (o.mirror !== undefined && (typeof o.mirror !== 'string' || (o.mirror !== '' && !isRegistry(o.mirror)))) return null
  if (!Array.isArray(o.excluded) || o.excluded.length > MAX_EXCLUDED || !o.excluded.every((n: unknown) => typeof n === 'string' && isNamespaceName(n))) return null
  return { replicas: o.replicas, excluded: [...new Set<string>(o.excluded)], ...(o.mirror ? { mirror: o.mirror } : {}) }
}

type Parsed = CsiOptions | MetallbOptions | KyvernoOptions
const OPTION_PARSERS: Record<BrickId, (o: any) => Parsed | null> = { csi: csiOptions, metallb: metallbOptions, kyverno: kyvernoOptions }
const isBrick = (b: unknown): b is BrickId => typeof b === 'string' && (BRICKS as string[]).includes(b)

async function handlePost(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const body = await req.json().catch(() => null)
  const brick = body?.brick
  const options = isBrick(brick) ? OPTION_PARSERS[brick](body?.options) : null
  if (!options) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_MANAGE)
  if (!access.ok) return access.response
  // Making a Proxmox identity with the connection's account takes connection.manage on it.
  const c = { ...contextOf(access, await actorName()), mayCreateIdentity: async (connectionId: string) => !(await checkPermission(PERMISSIONS.CONNECTION_MANAGE, 'connection', connectionId)) }
  let r: Awaited<ReturnType<typeof startBrickInstall>>
  try {
    if (brick === 'csi') r = await startBrickInstall(c, 'csi', options as CsiOptions)
    else if (brick === 'metallb') r = await startBrickInstall(c, 'metallb', options as MetallbOptions)
    else r = await startBrickInstall(c, 'kyverno', options as KyvernoOptions)
  } catch {
    return NextResponse.json({ error: 'unreachable' }, { status: 502 })
  }
  if (!r.ok) {
    const { ok: _ok, status, code, ...details } = r
    return NextResponse.json({ error: code, ...details }, { status })
  }
  return NextResponse.json({ operationId: r.operationId, ...(r.commands ? { commands: r.commands } : {}) }, { status: 202 })
}

async function handleDelete(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const brick = new URL(req.url).searchParams.get('brick')
  if (!isBrick(brick)) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_MANAGE)
  if (!access.ok) return access.response
  const rows = await getBricks(access.tenantId, id)
  if (!rows.some(r => r.brick === brick)) return NextResponse.json({ error: 'not_installed' }, { status: 404 })
  if (brick === 'csi') {
    let detection: InfraDetection
    try {
      detection = await detectInfra(access.input, rows)
    } catch {
      // Without the list of volumes, removing the driver could strand them.
      return NextResponse.json({ error: 'unreachable' }, { status: 502 })
    }
    if (detection.csiVolumes.length) return NextResponse.json({ error: 'volumes_exist', volumes: detection.csiVolumes }, { status: 409 })
  }
  // ProxCenter's policies go first, while Kyverno still runs to let them go.
  if (brick === 'kyverno') {
    const removed = await removeOurPolicies(access.input)
    if (!removed.ok) return NextResponse.json({ error: 'unreachable' }, { status: 502 })
  }
  const started = await startHelmUninstall(id, access.credential, BRICK_NAMESPACE[brick], BRICK_RELEASE[brick], false)
  if (!started.ok) return NextResponse.json({ error: started.code }, { status: started.status })
  // The identity goes only once the chart is gone: a failed uninstall keeps the driver, and its token.
  const op = await settled(started.value.id)
  if (op === 'failed') {
    // Kyverno stayed: its rules, removed before the chart, are written back.
    if (brick === 'kyverno') await restorePolicies(access.tenantId, id, access.input).catch(() => 'failed')
    return NextResponse.json({ error: 'uninstall_failed' }, { status: 502 })
  }
  if (op === 'running') {
    await setBrickStatus(access.tenantId, id, brick, { status: 'uninstalling', operationId: started.value.id, error: null })
    return NextResponse.json({ ok: true, pending: true, operationId: started.value.id }, { status: 202 })
  }
  const leftovers = await finishUninstall(access.tenantId, id, brick, access.input)
  return NextResponse.json({ ok: true, operationId: started.value.id, leftovers })
}

/** Waits a little for an uninstall (a chart without wait goes in seconds); past that, the card's next read ends it. */
const UNINSTALL_WAIT_MS = 20_000
const UNINSTALL_POLL_MS = 1_000

async function settled(operationId: string): Promise<'succeeded' | 'failed' | 'running'> {
  for (let waited = 0; waited <= UNINSTALL_WAIT_MS; waited += UNINSTALL_POLL_MS) {
    const op = await getHelmOperation(operationId)
    if (op.ok && (op.value.status === 'succeeded' || op.value.status === 'failed')) return op.value.status
    await new Promise(resolve => setTimeout(resolve, UNINSTALL_POLL_MS))
  }
  return 'running'
}

export const GET = handleGet
export const POST = withAudit({ ...AUDIT, action: 'create' }, handlePost)
export const DELETE = withAudit({ ...AUDIT, action: 'delete' }, handleDelete)

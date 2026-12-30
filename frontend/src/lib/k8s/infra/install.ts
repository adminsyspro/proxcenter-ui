// Installs an infrastructure brick into a cluster. Everything that touches
// Proxmox (the CSI identity and its ACLs, the region, a vDC tenant's
// networks) and the topology labels happens here, quickly, with the
// connection's credentials; the chart itself then installs in the
// background in the orchestrator, whose operation the card follows.
import { StorageV1Api, PatchStrategy, setHeaderOptions } from '@kubernetes/client-node'
import type { BuildKubeClientInput } from '@/lib/k8s/server/client'
import { buildKubeClient } from '@/lib/k8s/server/client'
import { withDeadline } from '@/lib/k8s/server/integrations'
import { resolveNodeVms } from '@/lib/k8s/server/nodeVms'
import { getConnectionById, type PveConn } from '@/lib/connections/getConnection'
import { pveFetch } from '@/lib/proxmox/client'
import { inOrder } from './inOrder'
import { getTenantInfrastructureScope } from '@/lib/tenant/infraScope'
import { getHelmOperation, startHelmInstall } from '@/lib/k8s/helm/actions'
import type { SanitizedCredential } from '@/lib/k8s/types'
import { BRICK_NAMESPACE, ORCHESTRATOR_BRICK, checkMetallbRange, csiValues, metallbManifests, parseMetallbRange, storageClassName, type BrickId } from './bricks'
import { detectInfra, type InfraDetection } from './detect'
import { syncTopologyLabels } from './labels'
import { csiIdentityCommands, ensureCsiIdentity, removeCsiIdentity } from './pveIdentity'
import { finishUninstall } from './uninstall'
import { getBricks, getCsiIdentity, putBrick, saveCsiIdentity, setBrickStatus, type BrickRow, type CsiIdentity } from './repo'
import { projectOfNamespace } from '@/lib/k8s/projects/repository'
import { kyvernoValues, type KyvernoOptions } from '@/lib/k8s/policies/engine'
import { clearDiscoveryCache } from '@/lib/k8s/server/discovery'
import { restorePolicies } from '@/lib/k8s/policies/settings'

export interface InstallContext {
  tenantId: string
  clusterId: string
  clusterName: string
  input: BuildKubeClientInput
  cred: SanitizedCredential
  by: string
  /** Whether the user may make a Proxmox identity with this connection's account (connection.manage); absent = allowed (a deployment already authorised). */
  mayCreateIdentity?: (connectionId: string) => Promise<boolean>
}

export interface CsiOptions {
  storages: string[]
  defaultStorage?: string
  /** Make the Proxmox class the default even though another class already is. */
  makeDefault?: boolean
  /** A token made by hand (the connection's account may not make one). */
  pastedToken?: { tokenId: string; secret: string }
}

export interface MetallbOptions {
  range: string
  /** The node subnet the range must stay in. */
  cidr: string
  gateway?: string
}

export type InstallResult =
  | { ok: true; operationId: string; commands?: string[]; status?: undefined; code?: undefined }
  | {
    ok: false
    status: number
    code: string
    reason?: string
    address?: string
    nodes?: string[]
    lb?: string
    missing?: string[]
    commands?: string[]
    partial?: string[]
    pveError?: string
    storages?: string[]
    operationId?: undefined
  }

const DEFAULT_CLASS = 'storageclass.kubernetes.io/is-default-class'

const refuse = (status: number, code: string, extra: Partial<Extract<InstallResult, { ok: false }>> = {}): InstallResult => ({ ok: false, status, code, ...extra })

/** The Proxmox cluster's name (the region of the CSI topology); a standalone node's own name. */
export async function regionOf(conn: PveConn): Promise<string> {
  const status = await pveFetch<{ type: string; name: string }[]>(conn, '/cluster/status')
  return status.find(s => s.type === 'cluster')?.name ?? status.find(s => s.type === 'node')?.name ?? conn.name
}

/** The subnets (and their gateways) of the SDN VNets a vDC tenant may use; one Proxmox call at a time. */
async function vdcSubnets(tenantId: string, vnetsByConnection: Map<string, Set<string>>): Promise<{ cidr: string; gateway?: string }[]> {
  const pairs = [...vnetsByConnection].flatMap(([connectionId, vnets]) => [...vnets].map(vnet => ({ connectionId, vnet })))
  const conns = new Map<string, PveConn>()
  const found = await inOrder(pairs, async ({ connectionId, vnet }) => {
    const conn = conns.get(connectionId) ?? await getConnectionById(connectionId, tenantId)
    conns.set(connectionId, conn)
    const subnets = await pveFetch<{ cidr?: string; subnet?: string; gateway?: string }[]>(conn, `/cluster/sdn/vnets/${encodeURIComponent(vnet)}/subnets`).catch(() => [])
    return subnets.flatMap(s => {
      const cidr = s.cidr ?? s.subnet?.replace(/^[^-]+-/, '').replace(/-(\d+)$/, '/$1')
      return cidr ? [{ cidr, ...(s.gateway ? { gateway: s.gateway } : {}) }] : []
    })
  })
  return found.flat()
}

/** The storages, among those picked, that no node of the cluster offers for VM disks; one Proxmox call per node. */
async function unknownStorages(conn: PveConn, pveNodes: string[], storages: string[]): Promise<string[]> {
  const offered = await inOrder([...new Set(pveNodes)], node =>
    pveFetch<{ storage: string }[]>(conn, `/nodes/${encodeURIComponent(node)}/storage?content=images&enabled=1`))
  const names = new Set(offered.flat().map(s => s.storage))
  return storages.filter(s => !names.has(s))
}

/** The URL without its trailing slashes. */
function withoutTrailingSlash(url: string): string {
  let end = url.length
  while (end > 0 && url[end - 1] === '/') end--
  return url.slice(0, end)
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

type Refusal = Extract<InstallResult, { ok: false }>
const isRefusal = (r: object): r is Refusal => 'ok' in r && r.ok === false

/** The Proxmox side of the cluster: every node linked to a VM, all on one connection. */
async function csiTarget(ctx: InstallContext, found: InfraDetection): Promise<Refusal | { conn: PveConn; links: { node: string; pveNode: string }[]; vmids: number[] }> {
  const links = (await resolveNodeVms(ctx.tenantId, ctx.clusterId, found.nodes.map(n => n.name))).nodes
  if (links.length === 0) return refuse(409, 'no_nodes') as Refusal
  const unlinked = links.filter(l => l.link === 'none' || !l.connectionId || !l.pveNode || !l.vmid).map(l => l.node)
  if (unlinked.length) return refuse(409, 'nodes_unlinked', { nodes: unlinked }) as Refusal
  const connections = [...new Set(links.map(l => l.connectionId!))]
  if (connections.length !== 1) return refuse(409, 'several_connections', { nodes: links.map(l => l.node) }) as Refusal
  return { conn: await getConnectionById(connections[0], ctx.tenantId), links: links.map(l => ({ node: l.node, pveNode: l.pveNode! })), vmids: links.map(l => l.vmid!) }
}

/**
 * The driver's identity: a pasted token (its ACL commands come back; an
 * identity ProxCenter made before is removed first), or one made with the
 * connection's account, which needs connection.manage.
 */
async function csiIdentity(ctx: InstallContext, conn: PveConn, options: CsiOptions, vmids: number[]): Promise<Refusal | { identity: CsiIdentity; commands?: string[] }> {
  const existing = await getCsiIdentity(ctx.tenantId, ctx.clusterId)
  if (options.pastedToken) {
    const commands: string[] = []
    if (existing?.managed) {
      const owner = existing.connectionId === conn.id ? conn : await getConnectionById(existing.connectionId, ctx.tenantId)
      commands.push(...(await removeCsiIdentity(owner, existing)).commands)
    }
    const pveUser = options.pastedToken.tokenId.split('!')[0]
    const identity: CsiIdentity = { connectionId: conn.id, pveUser, tokenId: options.pastedToken.tokenId, secret: options.pastedToken.secret, managed: false, storages: options.storages, vmids }
    return { identity, commands: [...commands, ...csiIdentityCommands(identity, 'acl')] }
  }
  if (ctx.mayCreateIdentity && !(await ctx.mayCreateIdentity(conn.id))) return refuse(403, 'connection_manage_required') as Refusal
  const made = await ensureCsiIdentity(conn, { clusterName: ctx.clusterName, clusterId: ctx.clusterId, storages: options.storages, vmids, existing })
  if (made.ok) return { identity: made.identity }
  if (made.identity) await saveCsiIdentity(ctx.tenantId, ctx.clusterId, made.identity)
  // A refusal names the missing right; any other Proxmox failure is said as such.
  const code = made.missing.length ? 'pve_rights' : 'pve_error'
  await putBrick(ctx.tenantId, ctx.clusterId, 'csi', { status: 'failed', options: { ...options, pastedToken: undefined }, error: code }, ctx.by)
  return refuse(made.missing.length ? 403 : 502, code, { missing: made.missing, commands: made.commands, partial: made.partial, ...(made.error ? { pveError: made.error } : {}) }) as Refusal
}

/** Takes the default mark off the class that holds it. */
async function demoteDefault(ctx: InstallContext, name: string): Promise<void> {
  const built = buildKubeClient(ctx.input)
  if (!built.ok || !built.makeApiClient) return
  await withDeadline(built.makeApiClient(StorageV1Api).patchStorageClass(
    { name, body: { metadata: { annotations: { [DEFAULT_CLASS]: 'false' } } } },
    setHeaderOptions('Content-Type', PatchStrategy.MergePatch),
  ))
}

/** The command that takes the default mark off a class, when the patch could not. */
const demoteCommand = (name: string) => `kubectl patch storageclass ${name} -p '{"metadata":{"annotations":{"${DEFAULT_CLASS}":"false"}}}'`

async function installCsi(ctx: InstallContext, options: CsiOptions, found: InfraDetection): Promise<InstallResult> {
  if (options.storages.length === 0) return refuse(400, 'no_storages')
  const target = await csiTarget(ctx, found)
  if (isRefusal(target)) return target
  const unknown = await unknownStorages(target.conn, target.links.map(l => l.pveNode), options.storages)
  if (unknown.length) return refuse(400, 'invalid_storage', { storages: unknown })
  const made = await csiIdentity(ctx, target.conn, options, target.vmids)
  if (isRefusal(made)) return made
  const { identity, commands } = made
  await saveCsiIdentity(ctx.tenantId, ctx.clusterId, identity)

  const region = await regionOf(target.conn)
  await syncTopologyLabels(ctx.input, region, target.links)

  // Ours becomes the default when asked, or when the cluster has none; the other one then loses its mark.
  // A cluster with no default class at all (RKE2 and kubeadm ship none) gets the first one even unasked:
  // otherwise every chart that asks a volume without a class stays Pending.
  // On a later install the cluster reads ours as its default class: keep that one (the automatic choice included).
  const chosen = options.defaultStorage ?? (found.defaultClass === null
    ? options.storages[0]
    : options.storages.find(s => storageClassName(s) === found.defaultClass))
  const ours = chosen ? storageClassName(chosen) : null
  const becomeDefault = !!ours && (options.makeDefault || found.defaultClass === null || found.defaultClass === ours)
  const values = csiValues({
    url: `${withoutTrailingSlash(target.conn.baseUrl)}/api2/json`,
    // The Proxmox CSI plugin runs inside the Kubernetes cluster and takes no
    // private authority: it verifies only against public ones, so a cluster
    // that ProxCenter trusts through its own authority (roadmap#226) keeps it
    // off as before.
    insecure: target.conn.insecureDev || !!target.conn.tls,
    tokenId: identity.tokenId,
    secret: identity.secret ?? '',
    region,
    storages: options.storages,
    ...(becomeDefault && chosen ? { defaultStorage: chosen } : {}),
  })
  const stored = { storages: options.storages, ...(options.defaultStorage ? { defaultStorage: options.defaultStorage } : {}), ...(options.makeDefault ? { makeDefault: true } : {}) }
  const launched = await launch(ctx, 'csi', values, [], stored, commands)
  // Only once the chart is on its way does the other class lose its mark: a refused launch leaves the cluster as it was.
  const other = becomeDefault && found.defaultClass && found.defaultClass !== ours ? found.defaultClass : null
  if (!launched.ok || !other) return launched
  try {
    await demoteDefault(ctx, other)
    return launched
  } catch {
    return { ...launched, commands: [...(launched.commands ?? []), demoteCommand(other)] }
  }
}

async function installMetallb(ctx: InstallContext, options: MetallbOptions, found: InfraDetection, rows: Pick<BrickRow, 'brick' | 'options'>[]): Promise<InstallResult> {
  if (found.serviceLb) return refuse(409, 'servicelb')
  if (found.otherLb) return refuse(409, 'other_lb', { lb: found.otherLb })
  const range = parseMetallbRange(options.range)
  if (!range.ok) return refuse(400, 'invalid_range', { reason: range.error })
  // The gateway known from the deployment (or a previous install) stays reserved when the card gives none.
  const known = rows.find(r => r.brick === 'metallb')?.options?.gateway
  const gateway = options.gateway || (typeof known === 'string' ? known : undefined)
  const reserved = [...found.nodes.map(n => n.internalIP).filter((ip): ip is string => !!ip), ...(gateway ? [gateway] : [])]
  const scope = await getTenantInfrastructureScope(ctx.tenantId)
  if (scope.kind === 'iaas') {
    const subnets = await vdcSubnets(ctx.tenantId, scope.vdcScope.vnetsByConnection ?? new Map())
    if (!subnets.some(s => checkMetallbRange(range, { cidr: s.cidr, reserved: [] }).ok)) return refuse(400, 'outside_vdc')
    reserved.push(...subnets.flatMap(s => (s.gateway ? [s.gateway] : [])))
  }
  const api = hostOf(ctx.cred.apiServerUrl)
  if (api) reserved.push(api)
  const fits = checkMetallbRange(range, { cidr: options.cidr, reserved })
  if (!fits.ok) return refuse(400, 'range_conflict', { reason: fits.error, ...(fits.address ? { address: fits.address } : {}) })
  return launch(ctx, 'metallb', {}, metallbManifests(range), { range: options.range, cidr: options.cidr, ...(gateway ? { gateway } : {}) })
}

async function launch(ctx: InstallContext, brick: BrickId, values: Record<string, unknown>, manifests: string[], stored: Record<string, unknown>, commands?: string[]): Promise<InstallResult> {
  const started = await startHelmInstall(ctx.clusterId, ctx.cred, ORCHESTRATOR_BRICK[brick], values, manifests)
  if (!started.ok) {
    await putBrick(ctx.tenantId, ctx.clusterId, brick, { status: 'failed', options: stored, error: started.code }, ctx.by)
    return refuse(started.status === 409 ? 409 : 502, started.code)
  }
  await putBrick(ctx.tenantId, ctx.clusterId, brick, { status: 'installing', options: stored, operationId: started.value.id }, ctx.by)
  return { ok: true, operationId: started.value.id, ...(commands ? { commands } : {}) }
}

/**
 * Kyverno: the chart only, nothing on the Proxmox side. A Kyverno installed
 * by someone else is never upgraded nor taken over, and neither is one next
 * to Gatekeeper (two admission controllers judging the same requests).
 */
function installKyverno(ctx: InstallContext, options: KyvernoOptions, found: InfraDetection): Promise<InstallResult> {
  if (found.gatekeeper) return Promise.resolve(refuse(409, 'gatekeeper'))
  const stored = { replicas: options.replicas, excluded: options.excluded, ...(options.mirror ? { mirror: options.mirror } : {}) }
  return launch(ctx, 'kyverno', kyvernoValues(options), [], stored)
}

/** Installs a brick: eligibility, Proxmox side, then the orchestrator's operation. */
export async function startBrickInstall(ctx: InstallContext, brick: 'csi', options: CsiOptions): Promise<InstallResult>
export async function startBrickInstall(ctx: InstallContext, brick: 'metallb', options: MetallbOptions): Promise<InstallResult>
export async function startBrickInstall(ctx: InstallContext, brick: 'kyverno', options: KyvernoOptions): Promise<InstallResult>
export async function startBrickInstall(ctx: InstallContext, brick: BrickId, options: CsiOptions | MetallbOptions | KyvernoOptions): Promise<InstallResult> {
  if (brick === 'csi') {
    const scope = await getTenantInfrastructureScope(ctx.tenantId)
    if (scope.kind === 'iaas') return refuse(403, 'vdc_tenant')
  }
  // The brick's namespace is made privileged and receives its credential (the
  // driver's Proxmox token): never one a project holds, whose members would read it.
  if (await projectOfNamespace(ctx.clusterId, BRICK_NAMESPACE[brick])) return refuse(409, 'namespace_in_project')
  // A bad range is refused before the cluster is even reached.
  if (brick === 'metallb') {
    const range = parseMetallbRange((options as MetallbOptions).range)
    if (!range.ok) return refuse(400, 'invalid_range', { reason: range.error })
  }
  const rows = await getBricks(ctx.tenantId, ctx.clusterId)
  const found = await detectInfra(ctx.input, rows)
  if (found[brick] === 'foreign') return refuse(409, 'present_foreign')
  if (brick === 'kyverno') return installKyverno(ctx, options as KyvernoOptions, found)
  return brick === 'csi' ? installCsi(ctx, options as CsiOptions, found) : installMetallb(ctx, options as MetallbOptions, found, rows)
}

/** Follows an uninstall left running: gone once the chart is (null), back to installed when it failed. */
async function refreshUninstall(tenantId: string, clusterId: string, row: BrickRow & { operationId: string }, input?: BuildKubeClientInput): Promise<BrickRow | null> {
  const op = await getHelmOperation(row.operationId)
  const status = op.ok ? op.value.status : op.status === 404 ? 'failed' : 'running'
  if (status === 'succeeded') {
    await finishUninstall(tenantId, clusterId, row.brick, input)
    return null
  }
  if (status !== 'failed') return row
  await setBrickStatus(tenantId, clusterId, row.brick, { status: 'installed', error: 'uninstall_failed', operationId: null })
  // Kyverno stayed: its rules, removed before the chart, are written back.
  if (row.brick === 'kyverno' && input) await restorePolicies(tenantId, clusterId, input).catch(() => 'failed')
  return { ...row, status: 'installed', error: 'uninstall_failed', operationId: null }
}

/**
 * Follows an install or an uninstall in progress: the orchestrator's operation
 * decides; null = the brick is gone. `input` reaches the cluster for what an
 * uninstall leaves to clean (Kyverno's webhooks).
 */
export async function refreshBrickStatus(tenantId: string, clusterId: string, row: BrickRow, input?: BuildKubeClientInput): Promise<BrickRow | null> {
  if (row.status === 'uninstalling' && row.operationId) return refreshUninstall(tenantId, clusterId, { ...row, operationId: row.operationId }, input)
  if (row.status !== 'installing' || !row.operationId) return row
  const op = await getHelmOperation(row.operationId)
  let next: Pick<BrickRow, 'status' | 'error' | 'version'>
  if (!op.ok) next = op.status === 404 ? { status: 'failed', error: 'operation_lost', version: row.version } : { status: 'installing', error: null, version: row.version }
  else if (op.value.status === 'succeeded') next = { status: 'installed', error: null, version: op.value.version ?? row.version }
  else if (op.value.status === 'failed') next = { status: 'failed', error: op.value.error ?? 'failed', version: row.version }
  else return row
  if (next.status !== row.status) await setBrickStatus(tenantId, clusterId, row.brick, { status: next.status, error: next.error ?? null, version: next.version ?? null })
  // Kyverno in place: the explorer reads the API groups again to offer its Policies view now.
  if (row.brick === 'kyverno' && next.status === 'installed') clearDiscoveryCache()
  return { ...row, ...next }
}

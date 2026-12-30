// The infrastructure bricks of a cluster (lot 5): the Proxmox CSI driver,
// MetalLB and Kyverno (admission policies, lot E). Pure rules: names, the Proxmox role, the chart values and the
// MetalLB range, checked before anything reaches the cluster or Proxmox.

export type BrickId = 'csi' | 'metallb' | 'kyverno'
export const BRICKS: BrickId[] = ['csi', 'metallb', 'kyverno']
/** The orchestrator's names for the embedded charts. */
export const ORCHESTRATOR_BRICK: Record<BrickId, string> = { csi: 'proxmox-csi', metallb: 'metallb', kyverno: 'kyverno' }
export const BRICK_NAMESPACE: Record<BrickId, string> = { csi: 'csi-proxmox', metallb: 'metallb-system', kyverno: 'kyverno' }
export const BRICK_RELEASE: Record<BrickId, string> = { csi: 'proxmox-csi-plugin', metallb: 'metallb', kyverno: 'kyverno' }

export const CSI_DRIVER = 'csi.proxmox.sinextra.dev'
export const PXC_CSI_ROLE = 'PxcCsi'
/** What the driver needs on the chosen storages and on the node VMs, nothing more. */
export const PXC_CSI_PRIVS = ['Datastore.Allocate', 'Datastore.AllocateSpace', 'Datastore.Audit', 'VM.Audit', 'VM.Config.Disk']
export const CSI_TOKEN_NAME = 'csi'
export const REGION_LABEL = 'topology.kubernetes.io/region'
export const ZONE_LABEL = 'topology.kubernetes.io/zone'
const DEFAULT_CLASS = 'storageclass.kubernetes.io/is-default-class'

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')

/** The prefix of every Proxmox user ProxCenter makes for a CSI driver. */
export const CSI_USER_PREFIX = 'pxc-csi-'

/**
 * The Proxmox user of a cluster's CSI driver, in the pve realm: the cluster's
 * name and the tail of its id, so two clusters of the same name (or the same
 * slug) never share a user.
 */
export function csiUserOf(clusterName: string, clusterId: string): string {
  const tail = `-${clusterId.slice(-6).toLowerCase()}@pve`
  const base = `${CSI_USER_PREFIX}${slug(clusterName)}`.slice(0, 64 - tail.length).replace(/-$/, '')
  return `${base}${tail}`
}

/** The StorageClass of one Proxmox storage. */
export function storageClassName(storage: string): string {
  return `proxmox-${slug(storage)}`.slice(0, 63).replace(/-$/, '')
}

export interface CsiValuesInput {
  url: string
  insecure: boolean
  tokenId: string
  secret: string
  region: string
  storages: string[]
  defaultStorage?: string
}

/** Values of the proxmox-csi-plugin chart: the Proxmox cluster, a class per storage. */
export function csiValues(i: CsiValuesInput): Record<string, unknown> {
  return {
    config: { clusters: [{ url: i.url, insecure: i.insecure, token_id: i.tokenId, token_secret: i.secret, region: i.region }] },
    storageClass: i.storages.map(storage => ({
      name: storageClassName(storage),
      storage,
      fstype: 'ext4',
      ...(storage === i.defaultStorage ? { annotations: { [DEFAULT_CLASS]: 'true' } } : {}),
    })),
  }
}

const MAX_RANGE = 256

function ipToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return null
  const parts = m.slice(1).map(Number)
  if (parts.some(p => p > 255)) return null
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]
}

const intToIp = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')

function cidrBounds(cidr: string): { first: number; last: number } | null {
  const [ip, bits, extra] = cidr.trim().split('/')
  const base = ipToInt(ip ?? '')
  const n = Number(bits)
  if (base === null || extra !== undefined || !/^\d{1,2}$/.test(bits ?? '') || n > 32) return null
  const size = 2 ** (32 - n)
  const first = Math.floor(base / size) * size
  return { first, last: first + size - 1 }
}

export type MetallbRange = { ok: true; first: string; last: string; count: number; error?: undefined } | { ok: false; error: string; first?: undefined; last?: undefined; count?: undefined }

/** A MetalLB range: `first-last` or a CIDR, IPv4, at most 256 addresses. */
export function parseMetallbRange(raw: string): MetallbRange {
  const v = raw.trim()
  if (v.includes(':')) return { ok: false, error: 'not_ipv4' }
  let first: number | null
  let last: number | null
  if (v.includes('/')) {
    const b = cidrBounds(v)
    if (!b) return { ok: false, error: 'invalid_format' }
    first = b.first
    last = b.last
  } else {
    const parts = v.split('-')
    if (parts.length !== 2) return { ok: false, error: 'invalid_format' }
    first = ipToInt(parts[0].trim())
    last = ipToInt(parts[1].trim())
    if (first === null || last === null) return { ok: false, error: 'invalid_format' }
  }
  if (last < first) return { ok: false, error: 'reversed' }
  const count = last - first + 1
  if (count > MAX_RANGE) return { ok: false, error: 'too_large' }
  return { ok: true, first: intToIp(first), last: intToIp(last), count }
}

/** The range inside the subnet, holding no reserved address (nodes, API, gateway). */
export function checkMetallbRange(range: { first: string; last: string }, ctx: { cidr: string; reserved: string[] }): { ok: true; error?: undefined; address?: undefined } | { ok: false; error: 'outside_subnet' | 'reserved' | 'invalid_subnet'; address?: string } {
  const net = cidrBounds(ctx.cidr)
  if (!net) return { ok: false, error: 'invalid_subnet' }
  const first = ipToInt(range.first)!
  const last = ipToInt(range.last)!
  if (first < net.first || last > net.last) return { ok: false, error: 'outside_subnet' }
  // The subnet's own network and broadcast addresses are no host's (a /31 or /32 has none).
  const edges = net.last - net.first >= 3 ? [intToIp(net.first), intToIp(net.last)] : []
  for (const r of [...ctx.reserved, ...edges]) {
    const n = ipToInt(r)
    if (n !== null && n >= first && n <= last) return { ok: false, error: 'reserved', address: r }
  }
  return { ok: true }
}

/** The address pool and its layer 2 announcement, applied after the chart. */
export function metallbManifests(range: { first: string; last: string }): string[] {
  return [
    ['apiVersion: metallb.io/v1beta1', 'kind: IPAddressPool', 'metadata:', '  name: proxcenter', '  namespace: metallb-system', 'spec:', '  addresses:', `    - ${range.first}-${range.last}`].join('\n'),
    ['apiVersion: metallb.io/v1beta1', 'kind: L2Advertisement', 'metadata:', '  name: proxcenter', '  namespace: metallb-system', 'spec:', '  ipAddressPools:', '    - proxcenter'].join('\n'),
  ]
}

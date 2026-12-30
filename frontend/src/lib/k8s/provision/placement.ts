// Where the VMs of a new cluster go: the control plane spread over distinct
// Proxmox hosts first, then each worker on the host with the most memory left.
// Pure functions over the host figures the wizard already reads (memory used
// and total per host), no Proxmox call of their own.

/** A Proxmox host and its memory, in bytes, as /connections/:id/nodes gives it. */
export interface HostCapacity {
  node: string
  mem: number
  maxmem: number
}

/** The host of each control-plane node and each worker, in order. */
export interface Placement {
  controlPlane: string[]
  workers: string[]
}

/** A host past this share of its memory once the cluster is placed is flagged. */
export const OVERLOAD_RATIO = 0.9

const MiB = 1024 * 1024

interface Slot {
  node: string
  free: number
  controlPlanes: number
}

function slots(hosts: HostCapacity[]): Slot[] {
  return hosts.map(h => ({ node: h.node, free: h.maxmem - h.mem, controlPlanes: 0 }))
}

/** The first slot that `better` prefers; ties keep the hosts' order. */
function pick(list: Slot[], better: (a: Slot, b: Slot) => boolean): Slot {
  return list.slice(1).reduce((best, s) => (better(s, best) ? s : best), list[0])
}

/**
 * Spreads `cpCount` control-plane nodes over the hosts with the fewest
 * control-plane nodes (the freest first), then places each worker on the host
 * with the most memory left after what is already placed. Without hosts every
 * node gets an empty host.
 */
export function autoPlace(hosts: HostCapacity[], cpCount: number, workerCount: number, cpMemoryMiB: number, workerMemoryMiB: number): Placement {
  if (hosts.length === 0) {
    return { controlPlane: new Array<string>(cpCount).fill(''), workers: new Array<string>(workerCount).fill('') }
  }
  const list = slots(hosts)
  const controlPlane: string[] = []
  for (let i = 0; i < cpCount; i++) {
    const s = pick(list, (a, b) => a.controlPlanes < b.controlPlanes || (a.controlPlanes === b.controlPlanes && a.free > b.free))
    s.controlPlanes += 1
    s.free -= cpMemoryMiB * MiB
    controlPlane.push(s.node)
  }
  const workers: string[] = []
  for (let i = 0; i < workerCount; i++) {
    const s = pick(list, (a, b) => a.free > b.free)
    s.free -= workerMemoryMiB * MiB
    workers.push(s.node)
  }
  return { controlPlane, workers }
}

/**
 * What is worth telling the operator about a placement: the hosts that carry
 * more than one control-plane node (losing one takes the quorum with it) and
 * the hosts whose memory would pass OVERLOAD_RATIO. `workerMemoryMiB` is the
 * memory of each worker, in order.
 */
export function placementWarnings(
  hosts: HostCapacity[],
  placement: Placement,
  cpMemoryMiB: number,
  workerMemoryMiB: number[],
): { sharedControlPlaneHosts: string[]; overloadedHosts: string[] } {
  const cpCount = new Map<string, number>()
  for (const h of placement.controlPlane) if (h) cpCount.set(h, (cpCount.get(h) ?? 0) + 1)
  const sharedControlPlaneHosts = [...cpCount].filter(([, n]) => n > 1).map(([h]) => h)

  const added = new Map<string, number>()
  const add = (h: string, mib: number) => {
    if (h) added.set(h, (added.get(h) ?? 0) + mib * MiB)
  }
  placement.controlPlane.forEach(h => add(h, cpMemoryMiB))
  placement.workers.forEach((h, i) => add(h, workerMemoryMiB[i] ?? 0))
  const overloadedHosts = hosts
    .filter(h => added.has(h.node) && h.maxmem > 0 && h.mem + (added.get(h.node) ?? 0) > h.maxmem * OVERLOAD_RATIO)
    .map(h => h.node)

  return { sharedControlPlaneHosts, overloadedHosts }
}

/**
 * The cluster's main host: the one of the first control-plane node, else the
 * first host chosen. The OS image is downloaded there first.
 */
export function primaryHost(placement: Placement, hosts: string[]): string {
  return placement.controlPlane.find(Boolean) ?? hosts[0] ?? ''
}

/** The entries every list has (by key), in the order of the first list. */
export function commonByKey<T>(lists: T[][], key: (item: T) => string): T[] {
  if (lists.length === 0) return []
  const rest = lists.slice(1).map(l => new Set(l.map(key)))
  return lists[0].filter(item => rest.every(s => s.has(key(item))))
}

interface HostedRequest {
  pveNode?: unknown
  controlPlane?: { pveNode?: unknown }[]
  workers?: { pveNode?: unknown }[]
}

/** The distinct hosts a deployment request uses: its main host and each node's own. */
export function requestHosts(req: HostedRequest): string[] {
  const nodes = [...(Array.isArray(req.controlPlane) ? req.controlPlane : []), ...(Array.isArray(req.workers) ? req.workers : [])]
  const hosts = [req.pveNode, ...nodes.map(n => n?.pveNode)].filter((h): h is string => typeof h === 'string' && h !== '')
  return [...new Set(hosts)]
}

interface PlacedNodes<N extends { pveNode?: string }> {
  controlPlane: N[]
  workers: N[]
}

/**
 * The nodes with their hosts from `placement`. Once the operator has placed
 * nodes by hand (`keepChosen`), a node that already has a host keeps it and
 * only the others take the placement's.
 */
export function applyPlacement<N extends { pveNode?: string }, T extends PlacedNodes<N>>(nodes: T, placement: Placement, keepChosen: boolean): T {
  const place = (list: N[], hosts: string[]) =>
    list.map((n, i) => (keepChosen && n.pveNode ? n : { ...n, pveNode: hosts[i] ?? '' }))
  return { ...nodes, controlPlane: place(nodes.controlPlane, placement.controlPlane), workers: place(nodes.workers, placement.workers) }
}

/** A datastore that cannot hold the disks placed on it: '' as host for a shared one. */
export interface DiskShortfall {
  host: string
  needGiB: number
  availGiB: number
}

/**
 * Datastores that reserve a disk's full size when it is created: ZFS (without
 * the sparse option, its default) and plain LVM. Ceph RBD, LVM-thin and file
 * datastores only take what the disk writes.
 */
const THICK_DATASTORES = new Set(['zfspool', 'lvm'])

/**
 * The VM datastore of each host against the disks placed there (GiB, the
 * control plane's then each worker's), with a shared datastore counted once
 * for all hosts. Proxmox refuses to grow a disk past the free space of a
 * thick datastore: better said before. A thin datastore, or one whose free
 * space is unknown, is left out.
 */
export function diskShortfalls(
  storagesByHost: Record<string, { storage: string; type?: string; avail?: number; shared?: number }[]>,
  vmDatastore: string,
  placement: Placement,
  cpDiskGiB: number,
  workerDiskGiB: number[],
): DiskShortfall[] {
  const GiB = 1024 ** 3
  const need = new Map<string, number>()
  const avail = new Map<string, number>()
  const add = (host: string, gib: number) => {
    const s = (storagesByHost[host] ?? []).find(x => x.storage === vmDatastore)
    if (!s || typeof s.avail !== 'number' || !THICK_DATASTORES.has(s.type ?? '')) return
    const key = s.shared === 1 ? '' : host
    need.set(key, (need.get(key) ?? 0) + gib)
    avail.set(key, Math.floor(s.avail / GiB))
  }
  placement.controlPlane.forEach(h => add(h, cpDiskGiB))
  placement.workers.forEach((h, i) => add(h, workerDiskGiB[i] ?? 0))
  const out: DiskShortfall[] = []
  for (const [host, needGiB] of need) {
    const availGiB = avail.get(host)
    if (availGiB !== undefined && needGiB > availGiB) out.push({ host, needGiB, availGiB })
  }
  return out
}

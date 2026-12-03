/*
   Is the setup of a Ceph cluster finished (ui#1450)? Initialized, Ceph holds
   no data until it has OSDs, and guests cannot use it until it has a pool.
   The cockpit offers to finish the setup at the first step still missing.
   Client-safe: no server import.
*/

export type CephSetupStep = 'osd' | 'pool'

interface SetupInventory {
  osds: { total: number; list: { host: string }[] }
  pools: { list: { name: string }[] }
}

/** The first missing step, null when nothing is missing or the inventory is not read yet. */
export function cephSetupStep(inv: SetupInventory | null | undefined): CephSetupStep | null {
  if (!inv) return null
  if (inv.osds.total === 0) return 'osd'
  // `.mgr` and the other pools Ceph creates for itself hold no guest data.
  if (!inv.pools.list.some(p => !p.name.startsWith('.'))) return 'pool'
  return null
}

/** Hosts holding at least one OSD: a pool of size N needs N of them to become healthy. */
export function osdHostCount(inv: SetupInventory | null | undefined): number {
  return inv ? new Set(inv.osds.list.map(o => o.host)).size : 0
}

// src/lib/vdc/vmidsCache.ts
// The guest ids of each tenant's vDC pools, as lib/alerts/vdcVmids resolved
// them. Kept apart from it so that a change of the vDC scope drops them too,
// without the scope module depending on the Proxmox client.

export interface VdcVmidsEntry {
  data: Map<string, Set<string>>
  expiry: number
}

/** Keys are `${tenantId}::${vdcId | 'all'}`. */
export const vdcVmidsCache = new Map<string, VdcVmidsEntry>()

export function setVdcVmids(key: string, entry: VdcVmidsEntry): void {
  vdcVmidsCache.set(key, entry)
}

/** Drops the entries of a tenant, every context included, or all of them. */
export function clearVdcVmidsCache(tenantId?: string): void {
  if (!tenantId) {
    vdcVmidsCache.clear()
    return
  }
  for (const key of vdcVmidsCache.keys()) {
    if (key.startsWith(`${tenantId}::`)) vdcVmidsCache.delete(key)
  }
}

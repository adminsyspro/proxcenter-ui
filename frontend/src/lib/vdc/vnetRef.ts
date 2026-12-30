// src/lib/vdc/vnetRef.ts
//
// The {vnet} path segment of the vDC VNet routes names a VNet by its display
// name, its Proxmox name or its id. The display name is the tenant's and can
// change; the Proxmox name and the id are stable keys for API integrations.
// When two VNets of a vDC answer to the same reference, the display name wins,
// then the Proxmox name, then the id.

type VnetKeys = { id: string; pveName: string; displayName: string | null }

/** Prisma filter matching a VNet by any of its three keys. */
export function vnetRefFilter(ref: string) {
  return { OR: [{ displayName: ref }, { pveName: ref }, { id: ref }] }
}

/** The VNet the reference names among the rows `vnetRefFilter` returned. */
export function pickVnetByRef<T extends VnetKeys>(rows: T[], ref: string): T | null {
  return rows.find(r => r.displayName === ref)
    ?? rows.find(r => r.pveName === ref)
    ?? rows.find(r => r.id === ref)
    ?? null
}

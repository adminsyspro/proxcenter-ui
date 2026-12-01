// src/lib/sdn/managed.ts
// SDN objects of a cluster that ProxCenter manages from another screen
// (issue #1491). The cluster SDN tab shows them read-only and its write
// routes refuse them: editing a vDC zone or VNet behind the vDC's back would
// desynchronise its VNI allocation, its peers or its IPAM.
//
// In Community there is no vDC, so every list here comes back empty.

import { prisma } from '@/lib/db/prisma'

export type ManagedKind = 'vdc' | 'vlanPool' | 'evpn' | 'sharedUplink'

export interface ManagedBy {
  kind: ManagedKind
  /** The vDC or EVPN zone name; the bridge for a VLAN pool zone. */
  name: string
}

/** Zones of the cluster owned by a vDC, a VLAN pool or a shared EVPN zone. */
export async function managedZones(connectionId: string): Promise<Map<string, ManagedBy>> {
  const [vdcs, vlanZones, evpnMembers] = await Promise.all([
    prisma.vdc.findMany({
      where: { connectionId, sdnZoneName: { not: null } },
      select: { name: true, sdnZoneName: true },
    }),
    prisma.sdnVlanZone.findMany({ where: { connectionId }, select: { zoneName: true, bridge: true } }),
    prisma.sdnEvpnZoneMember.findMany({
      where: { connectionId },
      select: { zone: { select: { name: true, zoneName: true } } },
    }),
  ])

  const out = new Map<string, ManagedBy>()
  for (const v of vdcs) if (v.sdnZoneName) out.set(v.sdnZoneName, { kind: 'vdc', name: v.name })
  for (const z of vlanZones) out.set(z.zoneName, { kind: 'vlanPool', name: z.bridge })
  for (const m of evpnMembers) out.set(m.zone.zoneName, { kind: 'evpn', name: m.zone.name })
  return out
}

/**
 * VNets of the cluster a vDC owns (its own networks, stretched and shared
 * EVPN networks included, each presence being an ordinary vDC VNet), plus the
 * provider VNets a vDC receives as a shared uplink.
 */
export async function managedVnets(connectionId: string): Promise<Map<string, ManagedBy>> {
  const [vnets, shared] = await Promise.all([
    prisma.vdcVnet.findMany({
      where: { vdc: { connectionId } },
      select: { pveName: true, vdc: { select: { name: true } } },
    }),
    prisma.vdcSharedBridge.findMany({
      where: { vdc: { connectionId } },
      select: { bridge: true, vdc: { select: { name: true } } },
    }),
  ])

  const out = new Map<string, ManagedBy>()
  for (const s of shared) if (!out.has(s.bridge)) out.set(s.bridge, { kind: 'sharedUplink', name: s.vdc.name })
  for (const v of vnets) out.set(v.pveName, { kind: 'vdc', name: v.vdc.name })
  return out
}

/** The refusal of a write on a managed object, naming where to change it. */
export function managedMessage(object: 'zone' | 'VNet', id: string, by: ManagedBy): string {
  switch (by.kind) {
    case 'vdc':
      return `The ${object} "${id}" belongs to the vDC "${by.name}": change it from the vDC.`
    case 'vlanPool':
      return `The ${object} "${id}" carries the VLAN networks of the vDCs on bridge ${by.name}: ProxCenter manages it.`
    case 'evpn':
      return `The ${object} "${id}" is the shared EVPN zone "${by.name}": change it from Settings > Virtual Datacenters > EVPN zones.`
    case 'sharedUplink':
      return `The ${object} "${id}" is a shared uplink of the vDC "${by.name}": remove it from the vDC first.`
  }
}

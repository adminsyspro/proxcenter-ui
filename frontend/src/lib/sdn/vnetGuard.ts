// src/lib/sdn/vnetGuard.ts
// Which VNets the cluster SDN tab may change (#1491), and the type of their zone.

import { pveFetch } from '@/lib/proxmox/client'

import { SdnInputError, SdnManagedError } from './errors'
import { managedMessage, managedVnets, managedZones } from './managed'

type Conn = Parameters<typeof pveFetch>[0]

function effective(obj: any): any {
  const pending = obj?.pending
  return pending && typeof pending === 'object' && !Array.isArray(pending) ? { ...obj, ...pending } : obj
}

/** The type of a zone, staged values included, or an input error when it does not exist. */
export async function zoneTypeOf(conn: Conn, zone: string): Promise<string> {
  const zones = (await pveFetch<any[]>(conn, '/cluster/sdn/zones?pending=1')) ?? []
  const z = zones.map(effective).find(x => x?.zone === zone)
  if (!z) throw new SdnInputError(`Zone "${zone}" does not exist on this cluster.`)
  if (z.state === 'deleted') throw new SdnInputError(`Zone "${zone}" is staged for removal.`)
  return String(z.type ?? '')
}

/** Refuses a VNet created in a zone ProxCenter manages. */
export async function assertZoneOpen(connectionId: string, zone: string): Promise<void> {
  const managed = (await managedZones(connectionId)).get(zone)
  if (managed) throw new SdnManagedError(`The VNets of zone "${zone}" are managed by ProxCenter. ${managedMessage('zone', zone, managed)}`)
}

/**
 * The zone and zone type of a VNet the tab may change. A vDC's VNet, a VNet
 * of a managed zone, and (on delete) a VNet a vDC receives as a shared
 * uplink are refused, naming the screen to use.
 */
export async function writableVnet(
  connectionId: string,
  conn: Conn,
  vnet: string,
  op: 'update' | 'delete' | 'subnets',
): Promise<{ zone: string; zoneType: string }> {
  const managed = (await managedVnets(connectionId)).get(vnet)
  if (managed && (managed.kind !== 'sharedUplink' || op === 'delete')) {
    throw new SdnManagedError(managedMessage('VNet', vnet, managed))
  }
  const current = effective(await pveFetch<any>(conn, `/cluster/sdn/vnets/${encodeURIComponent(vnet)}?pending=1`))
  const zone = String(current?.zone ?? '')
  if (!zone) throw new SdnInputError(`VNet "${vnet}" has no zone.`)
  await assertZoneOpen(connectionId, zone)
  return { zone, zoneType: await zoneTypeOf(conn, zone) }
}

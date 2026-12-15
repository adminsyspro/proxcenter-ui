// The address a portal dials for a desktop (roadmap#285): the first routable
// IPv4 the QEMU guest agent reports, else the first routable IPv6. Link-local,
// loopback and the like are dropped by the shared guest address helpers.
import { isIP } from 'node:net'

import type { PveConn } from '@/lib/connections/getConnection'
import { canonicalIp, guestAddressesFromAgent, isRoutableGuestAddress } from '@/lib/guestFileRestore/guestAddresses'
import { pveFetch } from '@/lib/proxmox/client'

export async function desktopAddress(conn: PveConn, node: string, vmid: number): Promise<string | null> {
  try {
    const data = await pveFetch<unknown>(conn, `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/agent/network-get-interfaces`)
    const addresses = guestAddressesFromAgent(data)
      .map(canonicalIp)
      .filter((a): a is string => a !== null && isRoutableGuestAddress(a))
    const v4 = addresses.find(a => isIP(a) === 4)
    if (v4) return v4
    const v6 = addresses.find(a => isIP(a) === 6)
    // The helpers expand IPv6; the URL parser gives the compressed form back.
    return v6 ? new URL(`http://[${v6}]`).hostname.slice(1, -1) : null
  } catch {
    return null
  }
}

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

/** Between two reads of a desktop that has just been started, and how long to keep reading. */
export const ADDRESS_POLL_INTERVAL_MS = 2_000
export const ADDRESS_POLL_LIMIT_MS = 25_000

/** Indirection for tests. */
export const _impl = { sleep: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)) }

/**
 * A desktop just powered on has no guest agent yet: read every
 * ADDRESS_POLL_INTERVAL_MS until an address shows or ADDRESS_POLL_LIMIT_MS
 * have passed. Otherwise one read.
 */
export async function waitForDesktopAddress(conn: PveConn, node: string, vmid: number, justStarted: boolean): Promise<string | null> {
  let host = await desktopAddress(conn, node, vmid)
  if (!justStarted) return host
  for (let waited = 0; !host && waited + ADDRESS_POLL_INTERVAL_MS <= ADDRESS_POLL_LIMIT_MS; waited += ADDRESS_POLL_INTERVAL_MS) {
    await _impl.sleep(ADDRESS_POLL_INTERVAL_MS)
    host = await desktopAddress(conn, node, vmid)
  }
  return host
}

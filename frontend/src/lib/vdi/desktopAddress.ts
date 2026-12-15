// The address a portal dials for a desktop (roadmap#285): the first routable
// IPv4 the QEMU guest agent reports, else the first routable IPv6. Link-local,
// loopback and the like are dropped by the shared guest address helpers.
import { isIP } from 'node:net'

import type { PveConn } from '@/lib/connections/getConnection'
import { canonicalIp, guestAddressesFromAgent, isRoutableGuestAddress } from '@/lib/guestFileRestore/guestAddresses'
import { pveFetch } from '@/lib/proxmox/client'

export async function desktopAddress(conn: PveConn, node: string, vmid: number, signal?: AbortSignal): Promise<string | null> {
  try {
    const data = await pveFetch<unknown>(conn, `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/agent/network-get-interfaces`, signal ? { signal } : {})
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
/**
 * Wall clock of the whole connect request, from its first line: under the 40 s
 * the portal waits for the answer, so it always gets the ticket or
 * desktop_unavailable (and well under the 60 s of the reverse proxy).
 */
export const ROUTE_DEADLINE_MS = 35_000

/** Indirection for tests (a fake clock, no real waiting). */
export const _impl = {
  now: () => Date.now(),
  /** Resolves after `ms`, or as soon as the signal fires. */
  sleep: (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
    if (signal?.aborted) return resolve()
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  }),
}

/**
 * A desktop just powered on has no guest agent yet: read every
 * ADDRESS_POLL_INTERVAL_MS until an address shows, ADDRESS_POLL_LIMIT_MS have
 * passed, the request's overall deadline (routeStart + ROUTE_DEADLINE_MS) comes
 * or `signal` (the client leaving) fires. Otherwise one read. Time is counted
 * on the clock, so slow reads use up the budget too, and each read is given
 * what remains as its own timeout.
 */
export async function waitForDesktopAddress(
  conn: PveConn, node: string, vmid: number,
  opts: { justStarted: boolean; routeStart: number; signal?: AbortSignal },
): Promise<string | null> {
  const deadline = opts.routeStart + ROUTE_DEADLINE_MS
  const end = opts.justStarted ? Math.min(_impl.now() + ADDRESS_POLL_LIMIT_MS, deadline) : deadline
  const read = async () => {
    const remaining = deadline - _impl.now()
    if (remaining <= 0 || opts.signal?.aborted) return null
    const budget = AbortSignal.timeout(remaining)
    return desktopAddress(conn, node, vmid, opts.signal ? AbortSignal.any([opts.signal, budget]) : budget)
  }
  let host = await read()
  if (!opts.justStarted) return host
  while (!host && !opts.signal?.aborted && _impl.now() + ADDRESS_POLL_INTERVAL_MS < end) {
    await _impl.sleep(ADDRESS_POLL_INTERVAL_MS, opts.signal)
    host = await read()
  }
  return host
}

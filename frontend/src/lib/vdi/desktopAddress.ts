// The address a portal dials for a desktop (roadmap#285): the first IPv4 the
// QEMU guest agent reports, else the first IPv6, that is inside a network of
// the pool and is no address of the infrastructure. A user who is root in the
// desktop chooses what the agent reports, so anything else is refused, also
// when the infrastructure's addresses cannot be read. Whose infrastructure is
// told in infrastructure.ts. Link-local, loopback and the like are dropped by
// the shared guest address helpers.
// Only for the protocol the portal dials itself, RDP: ProxCenter relays the
// consoles of the others. Called by the broker's connect route.
import { isIP } from 'node:net'

import type { PveConn } from '@/lib/connections/getConnection'
import { guestAddressesFromAgent } from '@/lib/guestFileRestore/guestAddresses'
import { pveFetch } from '@/lib/proxmox/client'

import { knownInfrastructureAddresses } from './infrastructure'
import { logVdiFailure } from './log'
import { networkContains } from './networks'

/** `refused`: the routable addresses reported that may not be dialed; empty when the agent said nothing. */
export type AddressResult = { address: string } | { address: null; refused: string[] }

/** The guest decides how much it reports: only this many addresses are compared, and audited when refused. */
const MAX_REPORTED = 256

/** The helpers expand IPv6; the URL parser gives the compressed form back. */
const shortForm = (address: string) => (isIP(address) === 6 ? new URL(`http://[${address}]`).hostname.slice(1, -1) : address)

/** What the pool says of its desktops: whose it is, and the networks they live in. */
type AddressRules = { tenantId: string; networks: string[] }

export async function desktopAddress(conn: PveConn, node: string, vmid: number, { tenantId, networks }: AddressRules, signal?: AbortSignal): Promise<AddressResult> {
  let reported: string[]
  try {
    // Canonical and routable: an IPv4-mapped IPv6 address comes out as its IPv4 one.
    reported = guestAddressesFromAgent(await pveFetch<unknown>(conn, `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/agent/network-get-interfaces`, signal ? { signal } : {})).slice(0, MAX_REPORTED)
  } catch {
    return { address: null, refused: [] }
  }
  if (reported.length === 0) return { address: null, refused: [] }

  const refuseAll = { address: null, refused: reported.map(shortForm) }
  let infrastructure: Set<string>
  try {
    infrastructure = await knownInfrastructureAddresses(tenantId, signal)
  } catch (e) {
    // The client leaving says nothing about the infrastructure; the deadline (a TimeoutError) does.
    if (!signal?.aborted || signal.reason?.name === 'TimeoutError') logVdiFailure('infrastructure addresses unreadable', e)
    return refuseAll
  }
  const admissible = reported.filter(a => !infrastructure.has(a) && networks.some(n => networkContains(n, a)))
  const address = admissible.find(a => isIP(a) === 4) ?? admissible[0]
  return address ? { address: shortForm(address) } : refuseAll
}

/** Between two reads of a desktop that has just been started, and how long to keep reading. */
export const ADDRESS_POLL_INTERVAL_MS = 2_000
export const ADDRESS_POLL_LIMIT_MS = 25_000
/**
 * Wall clock of the whole connect request, from its first line: under the 40 s
 * the portal waits for the answer, so it always gets the ticket or a refusal
 * (and well under the 60 s of the reverse proxy).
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
 * ADDRESS_POLL_INTERVAL_MS until an admissible address shows (refused ones do
 * not end the wait: the network may still be coming up), ADDRESS_POLL_LIMIT_MS have
 * passed, the request's overall deadline (routeStart + ROUTE_DEADLINE_MS) comes
 * or `signal` (the client leaving) fires. Otherwise one read. Time is counted
 * on the clock, so slow reads use up the budget too, and each read is given
 * what remains as its own timeout. A read that says nothing does not erase the
 * addresses an earlier one saw refused.
 */
export async function waitForDesktopAddress(
  conn: PveConn, node: string, vmid: number,
  opts: AddressRules & { justStarted: boolean; routeStart: number; signal?: AbortSignal },
): Promise<AddressResult> {
  const deadline = opts.routeStart + ROUTE_DEADLINE_MS
  const end = opts.justStarted ? Math.min(_impl.now() + ADDRESS_POLL_LIMIT_MS, deadline) : deadline
  const read = async (): Promise<AddressResult> => {
    const remaining = deadline - _impl.now()
    if (remaining <= 0 || opts.signal?.aborted) return { address: null, refused: [] }
    const budget = AbortSignal.timeout(remaining)
    return desktopAddress(conn, node, vmid, opts, opts.signal ? AbortSignal.any([opts.signal, budget]) : budget)
  }
  let result = await read()
  if (!opts.justStarted) return result
  while ('refused' in result && !opts.signal?.aborted && _impl.now() + ADDRESS_POLL_INTERVAL_MS < end) {
    await _impl.sleep(ADDRESS_POLL_INTERVAL_MS, opts.signal)
    const next = await read()
    if (!('refused' in next) || next.refused.length > 0) result = next
  }
  return result
}

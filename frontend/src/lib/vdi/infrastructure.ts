/**
 * The addresses of the infrastructure a pool's desktops must not have,
 * remembered between connections (roadmap#285): they rarely change, and
 * reading them costs two queries and the resolution of every host name. A
 * failure is never kept nor hidden behind older addresses: the caller refuses
 * the connection.
 *
 * They are those of the provider, whose clusters also run the desktops of the
 * vDCs, of ProxCenter itself and of the tenant of the pool. Not of the other
 * tenants: each registers the connections it likes, so one of them could
 * otherwise refuse the desktops of another.
 *
 * Read by desktopAddress.ts, when a desktop is opened over RDP.
 */
import { infrastructureAddresses } from '@/lib/guestFileRestore/guestAddresses'
import { DEFAULT_TENANT_ID } from '@/lib/tenant/constants'

const KEPT_MS = 60_000
/** A read that hangs must not hold every later connection. */
const READ_LIMIT_MS = 10_000

const MAX_KEPT_TENANTS = 256

/** Per tenant, the oldest read first. */
const kept = new Map<string, { read: Promise<Set<string>>; at: number }>()

/** For tests. */
export function _resetInfrastructure(): void {
  kept.clear()
}

/** For tests. */
export function _keptTenants(): number {
  return kept.size
}

/** The answer of `work`, or a rejection as soon as the signal fires. */
export function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Canonical addresses of the infrastructure for a pool of `tenantId`, at most
 * KEPT_MS old. Concurrent callers share one read; `signal` ends the wait of
 * its caller only.
 */
export function knownInfrastructureAddresses(tenantId: string, signal?: AbortSignal): Promise<Set<string>> {
  let mine = kept.get(tenantId)
  if (!mine || Date.now() - mine.at >= KEPT_MS) {
    const tenants = [...new Set([DEFAULT_TENANT_ID, tenantId])]
    const fresh = { read: unlessAborted(infrastructureAddresses(tenants), AbortSignal.timeout(READ_LIMIT_MS)), at: Date.now() }
    remember(tenantId, fresh)
    fresh.read.catch(() => { if (kept.get(tenantId) === fresh) kept.delete(tenantId) })
    mine = fresh
  }
  return signal ? unlessAborted(mine.read, signal) : mine.read
}

function remember(tenantId: string, entry: { read: Promise<Set<string>>; at: number }): void {
  // Taken out first, to be written again last.
  kept.delete(tenantId)
  for (const [id, { at }] of kept) {
    if (entry.at - at < KEPT_MS && kept.size < MAX_KEPT_TENANTS) break
    kept.delete(id)
  }
  kept.set(tenantId, entry)
}

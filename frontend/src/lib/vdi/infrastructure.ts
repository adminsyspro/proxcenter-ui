/**
 * The addresses of the infrastructure, remembered for the connect route
 * (roadmap#285): they rarely change, and reading them costs two queries and
 * the resolution of every host name. A failure is never kept nor hidden behind
 * older addresses: the caller refuses the connection.
 */
import { infrastructureAddresses } from '@/lib/guestFileRestore/guestAddresses'

const KEPT_MS = 60_000
/** A read that hangs must not hold every later connection. */
const READ_LIMIT_MS = 10_000

let kept: { read: Promise<Set<string>>; at: number } | null = null

/** For tests. */
export function _resetInfrastructure(): void {
  kept = null
}

/** The answer of `work`, or a rejection as soon as the signal fires. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Canonical addresses of the infrastructure, at most KEPT_MS old. Concurrent
 * callers share one read; `signal` ends the wait of its caller only.
 */
export function knownInfrastructureAddresses(signal?: AbortSignal): Promise<Set<string>> {
  if (!kept || Date.now() - kept.at >= KEPT_MS) {
    const mine = { read: unlessAborted(infrastructureAddresses(), AbortSignal.timeout(READ_LIMIT_MS)), at: Date.now() }
    kept = mine
    mine.read.catch(() => { if (kept === mine) kept = null })
  }
  return signal ? unlessAborted(kept.read, signal) : kept.read
}

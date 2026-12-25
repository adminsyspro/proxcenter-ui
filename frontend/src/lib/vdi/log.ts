/**
 * One log line for a VDI failure that does not reach the caller (an audit row
 * not written, a PVE call behind a bare error code): the error's message only,
 * one line, never a request body, a token or a ticket.
 */
import { safeLog } from '@/lib/log/sanitize'

export function logVdiFailure(what: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err)
  console.error(`[vdi] ${safeLog(what)}: ${safeLog(message)}`)
}

/** A portal asks again every few seconds, for 3 minutes. */
const TRACE_AGAIN_MS = 5 * 60_000
const traced = new Map<string, number>()

/** `logVdiFailure` for what a retry finds again: the same line once in TRACE_AGAIN_MS. */
export function traceVdiFailure(what: string, why: string): void {
  const now = Date.now()
  for (const [line, at] of traced) if (now - at >= TRACE_AGAIN_MS) traced.delete(line)
  const line = `${what}: ${why}`
  if (traced.has(line)) return
  traced.set(line, now)
  logVdiFailure(what, why)
}

/** For the tests. */
export const _resetTraces = () => traced.clear()

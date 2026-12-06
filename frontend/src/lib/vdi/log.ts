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

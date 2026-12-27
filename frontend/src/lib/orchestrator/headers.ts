// Lightweight header helper for Next.js API routes that proxy directly
// to the orchestrator via raw fetch() (instead of the orchestratorFetch
// client). These routes still need to send X-API-Key, otherwise the
// orchestrator auth middleware returns 401. Centralising the env read
// and the conditional header lets callers stay one-liner without
// silently dropping the key when ORCHESTRATOR_API_KEY is empty.
//
// Async since issue #1105: the actor headers (who is behind the call, for
// the orchestrator's own audit rows) come from the ambient request, and
// reading a session is asynchronous. Outside a request they are left out.

import { actorHeaders } from './actor'
import { tenantHeader } from './tenantHeader'

const ORCHESTRATOR_API_KEY = process.env.ORCHESTRATOR_API_KEY || ''

/**
 * Server identity only, no tenant and no actor: for a read of the whole
 * installation, which the orchestrator does not audit (the license). Never
 * resolves the principal, so it is safe to call while one is being resolved
 * (roadmap#208).
 */
export function orchestratorServiceHeaders(
  extra: Record<string, string> = {}
): Record<string, string> {
  const headers: Record<string, string> = { ...extra }
  if (ORCHESTRATOR_API_KEY) {
    headers['X-API-Key'] = ORCHESTRATOR_API_KEY
  }
  return headers
}

export async function orchestratorHeaders(
  extra: Record<string, string> = {}
): Promise<Record<string, string>> {
  // Server identity, tenant and actor are written AFTER the caller's extras on
  // purpose: a caller-supplied value must not override them.
  const headers: Record<string, string> = { ...extra, ...(await tenantHeader()), ...(await actorHeaders()) }
  if (ORCHESTRATOR_API_KEY) {
    headers['X-API-Key'] = ORCHESTRATOR_API_KEY
  }
  return headers
}

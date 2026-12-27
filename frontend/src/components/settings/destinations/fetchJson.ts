import { ApiRequestError } from '@/lib/api/apiRequestError'

// JSON fetch shared by the delivery destination cards (syslog collectors,
// notification channels): a non-2xx answer throws with the route's own
// `error` message, falling back to the raw body, then to the HTTP status.
// The parsed answer goes along as `body`, for the refusals that carry a code.
export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init)
  const text = await r.text()
  let json: any = null

  try {
    json = text ? JSON.parse(text) : null
  } catch {
    // not JSON
  }

  if (!r.ok) throw new ApiRequestError(json?.error || text || `HTTP ${r.status}`, json)

  return json as T
}

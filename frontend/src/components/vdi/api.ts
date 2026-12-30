// Calls of the VDI screens (roadmap#285). A refusal comes back as the API's
// error code, shown through vdiErrorText.
// `limitMs`: past it, `no_answer`: nobody knows what came of the call.

/** An application server has 30 s to answer, and ProxCenter some more to say so. */
export const SERVER_LIMIT_MS = 60_000

// Each caller knows the shape of its own answer.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function vdiSend(url: string, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', body?: unknown, limitMs?: number): Promise<{ ok: true; data: any } | { ok: false; code: string; violations?: string[]; pools?: string[]; fields?: string[] }> {
  const limit = limitMs === undefined ? undefined : AbortSignal.timeout(limitMs)
  try {
    const res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(limit && { signal: limit }),
    })
    const json = await res.json().catch(() => ({}))
    if (limit?.aborted) return { ok: false, code: 'no_answer' }
    if (!res.ok) {
      const fields = json?.details?.fieldErrors
      return {
        ok: false,
        code: typeof json?.error === 'string' ? json.error : 'generic',
        // A quota refusal comes with the tenant's figures, that of a domain with the names of the pools in the way.
        ...(Array.isArray(json?.violations) && { violations: json.violations }),
        ...(Array.isArray(json?.pools) && { pools: json.pools }),
        ...(fields && typeof fields === 'object' && { fields: Object.keys(fields) }),
      }
    }
    return { ok: true, data: json?.data }
  } catch {
    return { ok: false, code: limit?.aborted ? 'no_answer' : 'generic' }
  }
}

// Calls of the VDI screens (roadmap#285). A refusal comes back as the API's
// error code, shown through vdiErrorText.
export async function vdiSend(url: string, method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', body?: unknown): Promise<{ ok: true; data: any } | { ok: false; code: string; violations?: string[] }> {
  try {
    const res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) {
      // A quota refusal comes with the tenant's figures.
      return { ok: false, code: typeof json?.error === 'string' ? json.error : 'generic', ...(Array.isArray(json?.violations) && { violations: json.violations }) }
    }
    return { ok: true, data: json?.data }
  } catch {
    return { ok: false, code: 'generic' }
  }
}

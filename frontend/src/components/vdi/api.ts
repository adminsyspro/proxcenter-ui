// Calls of the VDI screens (roadmap#285). A refusal comes back as the API's
// error code, shown through vdiErrorText.
export async function vdiSend(url: string, method: 'POST' | 'PATCH' | 'DELETE', body?: unknown): Promise<{ ok: true; data: any } | { ok: false; code: string }> {
  try {
    const res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) return { ok: false, code: typeof json?.error === 'string' ? json.error : 'generic' }
    return { ok: true, data: json?.data }
  } catch {
    return { ok: false, code: 'generic' }
  }
}

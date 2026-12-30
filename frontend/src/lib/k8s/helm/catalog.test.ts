import { describe, it, expect, vi, beforeEach } from 'vitest'

const fetchMock = vi.fn()
vi.mock('@/lib/orchestrator/client', () => ({
  orchestratorFetch: (...a: any[]) => fetchMock(...a),
  parseOrchestratorError: (e: unknown) => {
    const m = /^Orchestrator (\d+): ([\s\S]*)$/.exec(e instanceof Error ? e.message : '')
    if (!m) return null
    try {
      const p = JSON.parse(m[2])
      return { status: Number(m[1]), message: p.error, details: p }
    } catch {
      return { status: Number(m[1]), message: m[2] }
    }
  },
}))

import { searchCatalog, getCatalogPackage, inspectChart } from './catalog'

beforeEach(() => fetchMock.mockReset())

describe('searchCatalog', () => {
  it('posts the query intact with a 20 s timeout and returns the payload', async () => {
    fetchMock.mockResolvedValue({ packages: [{ id: 'p' }], total: 1 })
    const q = { text: 'graf ana&x', offset: 20, limit: 20, official: true, verified: false }
    const r = await searchCatalog(q)
    expect(r).toEqual({ ok: true, value: { packages: [{ id: 'p' }], total: 1 } })
    expect(fetchMock).toHaveBeenCalledWith('/k8s/helm/catalog/search', { method: 'POST', body: q, timeout: 20000 })
  })
  it('defaults missing lists so a short answer never crashes', async () => {
    fetchMock.mockResolvedValue({})
    expect(await searchCatalog({ text: 'ab', offset: 0, limit: 20, official: false, verified: false })).toEqual({ ok: true, value: { packages: [], total: 0 } })
  })
})

describe('getCatalogPackage', () => {
  it('posts the repo, chart and version', async () => {
    fetchMock.mockResolvedValue({ id: 'p', readme: '' })
    await getCatalogPackage('grafana', 'grafana', '1.2.3')
    expect(fetchMock).toHaveBeenCalledWith('/k8s/helm/catalog/package', { method: 'POST', body: { repo: 'grafana', chart: 'grafana', version: '1.2.3' }, timeout: 20000 })
  })
  it('omits an absent version', async () => {
    fetchMock.mockResolvedValue({ id: 'p' })
    await getCatalogPackage('grafana', 'grafana')
    expect(fetchMock.mock.calls[0][1].body).toEqual({ repo: 'grafana', chart: 'grafana' })
  })
})

describe('inspectChart', () => {
  it('waits up to 55 s', async () => {
    fetchMock.mockResolvedValue({ name: 'g' })
    const src = { type: 'artifacthub' as const, repo: 'grafana', chart: 'grafana' }
    expect(await inspectChart(src, '1.0.0')).toEqual({ ok: true, value: { name: 'g' } })
    expect(fetchMock).toHaveBeenCalledWith('/k8s/helm/chart/inspect', { method: 'POST', body: { source: src, version: '1.0.0' }, timeout: 55000 })
  })
  it('hands the caller\'s signal to the orchestrator call: a dropped request aborts it', async () => {
    let seen: AbortSignal | undefined
    fetchMock.mockImplementationOnce((_path: string, opts: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
      seen = opts.signal
      opts.signal?.addEventListener('abort', () => reject(new Error('This operation was aborted')))
    }))
    const caller = new AbortController()
    const pending = inspectChart({ type: 'artifacthub', repo: 'grafana', chart: 'grafana' }, '1.0.0', caller.signal)
    caller.abort()
    expect(seen).toBe(caller.signal)
    expect(await pending).toEqual({ ok: false, status: 502, code: 'orchestrator_unavailable' })
  })
})

describe('failures', () => {
  it('relays the orchestrator status and stable code, never its text', async () => {
    fetchMock.mockRejectedValueOnce(new Error('Orchestrator 429: {"error":"too many calls from 10.0.0.1","code":"catalog_rate_limited"}'))
    expect(await getCatalogPackage('a', 'b')).toEqual({ ok: false, status: 429, code: 'catalog_rate_limited' })
  })
  it('keeps the status of an unknown code when it looks like a code, else says unavailable', async () => {
    fetchMock.mockRejectedValueOnce(new Error('Orchestrator 500: {"error":"x","code":"some_new_code"}'))
    expect(await getCatalogPackage('a', 'b')).toEqual({ ok: false, status: 500, code: 'some_new_code' })
    fetchMock.mockRejectedValueOnce(new Error('Orchestrator 500: {"error":"x","code":"Bad Code 10.0.0.1"}'))
    expect(await getCatalogPackage('a', 'b')).toEqual({ ok: false, status: 500, code: 'orchestrator_unavailable' })
    fetchMock.mockRejectedValueOnce(new Error('Orchestrator 500: <html>'))
    expect(await getCatalogPackage('a', 'b')).toEqual({ ok: false, status: 500, code: 'orchestrator_unavailable' })
  })
  it('a 401 or 403 of the orchestrator (its key, its licence) is 502 orchestrator_unavailable, never a refusal of the user', async () => {
    fetchMock.mockRejectedValueOnce(new Error('Orchestrator 401: {"error":"unauthorized"}'))
    expect(await inspectChart({ type: 'artifacthub', repo: 'a', chart: 'b' }, '1.0.0')).toEqual({ ok: false, status: 502, code: 'orchestrator_unavailable' })
    fetchMock.mockRejectedValueOnce(new Error('Orchestrator 403: {"error":"feature not licensed","code":"license_required"}'))
    expect(await getCatalogPackage('a', 'b')).toEqual({ ok: false, status: 502, code: 'orchestrator_unavailable' })
  })
  it('answers 502 orchestrator_unavailable when it cannot be reached', async () => {
    fetchMock.mockRejectedValueOnce(new Error('fetch failed'))
    expect(await searchCatalog({ text: 'ab', offset: 0, limit: 20, official: false, verified: false })).toEqual({ ok: false, status: 502, code: 'orchestrator_unavailable' })
  })
})

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const getCurrentTenantIdMock = vi.fn<() => Promise<string | null>>()
const DEFAULT_TENANT_ID = 'default'

vi.mock('@/lib/tenant', () => ({
  getCurrentTenantId: getCurrentTenantIdMock,
  DEFAULT_TENANT_ID,
}))

const getPrincipalMock = vi.fn<() => Promise<any>>()

vi.mock('@/lib/auth/principal', () => ({ getPrincipal: getPrincipalMock }))

function jsonResponse(body: unknown, init: Partial<{ ok: boolean; status: number }> = {}) {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

function textErrorResponse(status: number, body: string) {
  return {
    ok: false,
    status,
    json: async () => ({}),
    text: async () => body,
  }
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  getCurrentTenantIdMock.mockReset()
  getCurrentTenantIdMock.mockResolvedValue(null)
  getPrincipalMock.mockReset()
  getPrincipalMock.mockResolvedValue({ ok: true })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('orchestratorFetch', () => {
  it('builds the URL by prefixing /api/v1 and uses GET by default', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }))

    const { orchestratorFetch } = await import('./client')
    const result = await orchestratorFetch<{ ok: boolean }>('/drs/status')

    expect(result).toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/drs/status')
    expect(init.method).toBe('GET')
    expect(init.headers['Content-Type']).toBe('application/json')
    expect(init.body).toBeUndefined()
    expect(init.cache).toBe('no-store')
  })

  it('serialises the body for POST and sets the method', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'r1' }))

    const { orchestratorFetch } = await import('./client')
    await orchestratorFetch('/rules', { method: 'POST', body: { name: 'pin-db' } })

    const [, init] = fetchMock.mock.calls[0]
    expect(init.method).toBe('POST')
    expect(init.body).toBe(JSON.stringify({ name: 'pin-db' }))
  })

  it('names the caller in the actor headers, and omits them outside a request (#1105)', async () => {
    getPrincipalMock.mockResolvedValueOnce({
      ok: true,
      principal: { kind: 'session', userId: 'u1', userEmail: 'alice@example.org', tenantId: 'default', connectionIds: null },
    })
    fetchMock.mockResolvedValue(jsonResponse({}))

    const { orchestratorFetch } = await import('./client')
    await orchestratorFetch('/drs/recommendations/r1/execute', { method: 'POST' })

    expect(fetchMock.mock.calls[0][1].headers['X-ProxCenter-Actor-Id']).toBe('u1')
    expect(fetchMock.mock.calls[0][1].headers['X-ProxCenter-Actor-Email']).toBe('alice@example.org')

    getPrincipalMock.mockRejectedValueOnce(new Error('headers() was called outside a request scope'))
    await orchestratorFetch('/drs/status')

    expect(fetchMock.mock.calls[1][1].headers).not.toHaveProperty('X-ProxCenter-Actor-Id')
    expect(fetchMock.mock.calls[1][1].headers).not.toHaveProperty('X-ProxCenter-Actor-Email')
  })

  it('forwards the tenant header when the current tenant is not the default', async () => {
    getCurrentTenantIdMock.mockResolvedValueOnce('tenant-42')
    fetchMock.mockResolvedValueOnce(jsonResponse({}))

    const { orchestratorFetch } = await import('./client')
    await orchestratorFetch('/metrics')

    const [, init] = fetchMock.mock.calls[0]
    expect(init.headers['X-Tenant-ID']).toBe('tenant-42')
  })

  it('omits the tenant header for the default (provider) tenant', async () => {
    getCurrentTenantIdMock.mockResolvedValueOnce(DEFAULT_TENANT_ID)
    fetchMock.mockResolvedValueOnce(jsonResponse({}))

    const { orchestratorFetch } = await import('./client')
    await orchestratorFetch('/metrics')

    const [, init] = fetchMock.mock.calls[0]
    expect(init.headers['X-Tenant-ID']).toBeUndefined()
  })

  it('still issues the request when tenant resolution throws (background job context)', async () => {
    getCurrentTenantIdMock.mockRejectedValueOnce(new Error('no session'))
    fetchMock.mockResolvedValueOnce(jsonResponse({}))

    const { orchestratorFetch } = await import('./client')
    await orchestratorFetch('/health')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0]
    expect(init.headers['X-Tenant-ID']).toBeUndefined()
  })

  it('propagates TenantAccessError without issuing a provider-mode request', async () => {
    const denied = new Error('Tenant not available for this session')
    denied.name = 'TenantAccessError'
    getCurrentTenantIdMock.mockRejectedValueOnce(denied)

    const { orchestratorFetch } = await import('./client')

    await expect(orchestratorFetch('/health')).rejects.toBe(denied)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('raises Error with status and body when the response is not ok', async () => {
    fetchMock.mockResolvedValueOnce(textErrorResponse(404, 'rule not found'))

    const { orchestratorFetch } = await import('./client')
    await expect(orchestratorFetch('/rules/missing')).rejects.toThrow(
      'Orchestrator 404: rule not found',
    )
  })

  it('tags ECONNREFUSED as ORCHESTRATOR_UNAVAILABLE so callers can downgrade quietly', async () => {
    const connErr: any = new Error('fetch failed')
    connErr.cause = { code: 'ECONNREFUSED' }
    fetchMock.mockRejectedValueOnce(connErr)

    const { orchestratorFetch } = await import('./client')
    await expect(orchestratorFetch('/health')).rejects.toMatchObject({
      message: 'Orchestrator unavailable',
      code: 'ORCHESTRATOR_UNAVAILABLE',
    })
  })

  it('tags ENOTFOUND as ORCHESTRATOR_UNAVAILABLE', async () => {
    const connErr: any = new Error('fetch failed')
    connErr.cause = { code: 'ENOTFOUND' }
    fetchMock.mockRejectedValueOnce(connErr)

    const { orchestratorFetch } = await import('./client')
    await expect(orchestratorFetch('/health')).rejects.toMatchObject({
      code: 'ORCHESTRATOR_UNAVAILABLE',
    })
  })

  it('re-throws unknown errors verbatim instead of swallowing them', async () => {
    fetchMock.mockRejectedValueOnce(new Error('TLS handshake failed'))

    const { orchestratorFetch } = await import('./client')
    await expect(orchestratorFetch('/health')).rejects.toThrow('TLS handshake failed')
  })

  it('translates AbortError to a timeout message', async () => {
    const abortErr = new Error('aborted')
    abortErr.name = 'AbortError'
    fetchMock.mockRejectedValueOnce(abortErr)

    const { orchestratorFetch } = await import('./client')
    await expect(orchestratorFetch('/slow')).rejects.toThrow('Orchestrator request timeout')
  })

  it('aborts the fetch when the caller signal fires, and when it already fired', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}))
    const { orchestratorFetch } = await import('./client')
    const caller = new AbortController()

    await orchestratorFetch('/microseg/c1/clusters', { signal: caller.signal })
    const sent = fetchMock.mock.calls[0][1].signal as AbortSignal

    expect(sent.aborted).toBe(false)
    caller.abort()
    expect(sent.aborted).toBe(true)

    await orchestratorFetch('/microseg/c1/clusters', { signal: caller.signal })
    expect((fetchMock.mock.calls[1][1].signal as AbortSignal).aborted).toBe(true)
  })
})

describe('OrchestratorClient axios-style wrapper', () => {
  it('get returns { data, status: 200 }', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ enabled: true }))

    const { getOrchestratorClient } = await import('./client')
    const res = await getOrchestratorClient().get<{ enabled: boolean }>('/drs/status')

    expect(res).toEqual({ data: { enabled: true }, status: 200 })
  })

  it('post forwards the body and uses POST', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'accepted' }))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().post('/drs/recommendations/r1/approve', { note: 'ok' })

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/drs/recommendations/r1/approve')
    expect(init.method).toBe('POST')
    expect(init.body).toBe(JSON.stringify({ note: 'ok' }))
  })

  it('testSSHConnection hits /connections/<id>/test-ssh with POST', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, nodes: [] }))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().testSSHConnection('conn-abc')

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/connections/conn-abc/test-ssh')
    expect(init.method).toBe('POST')
  })

  it('getMetricsHistory builds the right query string', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().getMetricsHistory('conn-1', '2026-01-01', '2026-01-02')

    const [url] = fetchMock.mock.calls[0]
    expect(url).toBe(
      'http://localhost:8080/api/v1/metrics/conn-1/history?from=2026-01-01&to=2026-01-02',
    )
  })

  it('getMetricsHistory omits the query string when neither from nor to are set', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().getMetricsHistory('conn-1')

    const [url] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/metrics/conn-1/history')
  })

  it('listMirrorSnapshots hits /replication/snapshots with GET and no query string by default', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().listMirrorSnapshots()

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/replication/snapshots')
    expect(init.method).toBe('GET')
  })

  it('listMirrorSnapshots forwards the cluster_id filter', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().listMirrorSnapshots({ clusterId: 'conn-1' })

    const [url] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/replication/snapshots?cluster_id=conn-1')
  })

  it('listMirrorSnapshots forwards the vmid filter', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().listMirrorSnapshots({ vmid: 100 })

    const [url] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/replication/snapshots?vmid=100')
  })

  it('listMirrorSnapshots forwards both filters and keeps a zero vmid', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().listMirrorSnapshots({ clusterId: 'conn-1', vmid: 0 })

    const [url] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/replication/snapshots?cluster_id=conn-1&vmid=0')
  })

  it('listMirrorSnapshots omits the query string for an empty cluster_id', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().listMirrorSnapshots({ clusterId: '' })

    const [url] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/replication/snapshots')
  })

  it('getRecommendations toggles the validate query flag', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().getRecommendations(true)

    const [url] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/drs/recommendations?validate=true')
  })

  it('getPlanRestorePoints hits /replication/plans/<id>/restore-points with GET', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ vms: [] }))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().getPlanRestorePoints('plan-1')

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/replication/plans/plan-1/restore-points')
    expect(init.method).toBe('GET')
  })

  it('executeFailover forwards the restore_points body on POST', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'exec-1' }))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().executeFailover('plan-1', { restore_points: { 100: 'snap-1' } })

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/replication/plans/plan-1/failover')
    expect(init.method).toBe('POST')
    expect(init.body).toBe(JSON.stringify({ restore_points: { 100: 'snap-1' } }))
  })

  it('failbackCutover hits /replication/plans/<id>/failback-cutover with POST', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'cutover_started' }))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().failbackCutover('plan-1')

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/replication/plans/plan-1/failback-cutover')
    expect(init.method).toBe('POST')
  })

  it('failbackCancel hits /replication/plans/<id>/failback-cancel with POST', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'cancelled' }))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().failbackCancel('plan-1')

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/replication/plans/plan-1/failback-cancel')
    expect(init.method).toBe('POST')
  })

  it('clearRecoveryHistory hits /replication/plans/<id>/history with DELETE', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ deleted: 3 }))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().clearRecoveryHistory('plan-1')

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/replication/plans/plan-1/history')
    expect(init.method).toBe('DELETE')
  })

  it('getExecutionScreenshots hits /replication/executions/<id>/screenshots with GET', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().getExecutionScreenshots('exec-1')

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/replication/executions/exec-1/screenshots')
    expect(init.method).toBe('GET')
  })
})

describe('parseOrchestratorError', () => {
  it('returns null when the error message does not match the Orchestrator <status>: <body> shape', async () => {
    const { parseOrchestratorError } = await import('./client')

    expect(parseOrchestratorError(new Error('TLS handshake failed'))).toBeNull()
    expect(parseOrchestratorError('a plain string')).toBeNull()
    expect(parseOrchestratorError(undefined)).toBeNull()
  })

  it('extracts the status and message from a JSON error body', async () => {
    const { parseOrchestratorError } = await import('./client')
    const error = new Error(`Orchestrator 409: ${JSON.stringify({ error: 'a failback is already in progress' })}`)

    expect(parseOrchestratorError(error)).toEqual({ status: 409, message: 'a failback is already in progress', details: { error: 'a failback is already in progress' } })
  })

  it('falls back to the raw body text when the JSON has no error field', async () => {
    const { parseOrchestratorError } = await import('./client')
    const error = new Error(`Orchestrator 500: ${JSON.stringify({ code: 'internal' })}`)

    expect(parseOrchestratorError(error)).toEqual({ status: 500, message: JSON.stringify({ code: 'internal' }) })
  })

  it('falls back to the raw body text when the body is not JSON', async () => {
    const { parseOrchestratorError } = await import('./client')
    const error = new Error('Orchestrator 502: bad gateway upstream')

    expect(parseOrchestratorError(error)).toEqual({ status: 502, message: 'bad gateway upstream' })
  })

  it('falls back to a generic message when the body is empty', async () => {
    const { parseOrchestratorError } = await import('./client')
    const error = new Error('Orchestrator 503: ')

    expect(parseOrchestratorError(error)).toEqual({ status: 503, message: 'Orchestrator error 503' })
  })
})

describe('leader routing (ui#803 defect 2)', () => {
  const ORIG = process.env.ORCHESTRATOR_LEADER_URL

  afterEach(() => {
    if (ORIG === undefined) delete process.env.ORCHESTRATOR_LEADER_URL
    else process.env.ORCHESTRATOR_LEADER_URL = ORIG
    vi.resetModules()
  })

  async function fetchPathWithLeaderUrl(path: string, leaderUrl?: string) {
    if (leaderUrl === undefined) delete process.env.ORCHESTRATOR_LEADER_URL
    else process.env.ORCHESTRATOR_LEADER_URL = leaderUrl
    vi.resetModules()
    const localFetch = vi.fn().mockResolvedValue(jsonResponse({ ok: true }))
    vi.stubGlobal('fetch', localFetch)
    const { orchestratorFetch } = await import('./client')
    await orchestratorFetch(path)
    return localFetch.mock.calls[0][0] as string
  }

  it('routes /microseg to the leader URL when set, and only /microseg', async () => {
    const leader = 'http://127.0.0.1:8081'
    expect(await fetchPathWithLeaderUrl('/microseg/c1/policy', leader)).toBe(`${leader}/api/v1/microseg/c1/policy`)
    expect(await fetchPathWithLeaderUrl('/microseg/c1/runs?limit=5', leader)).toBe(`${leader}/api/v1/microseg/c1/runs?limit=5`)
    expect(await fetchPathWithLeaderUrl('/microsegment', leader)).toBe('http://localhost:8080/api/v1/microsegment')
    expect(await fetchPathWithLeaderUrl('/firewall/microseg/c1/vms', leader)).toBe('http://localhost:8080/api/v1/firewall/microseg/c1/vms')
  })

  // The receiver of the firewall log forwarders and the runs that install
  // them live on the leader, like the micro-segmentation engine they feed.
  it('routes /logfwd to the leader URL when set, and only /logfwd', async () => {
    const leader = 'http://127.0.0.1:8081'
    expect(await fetchPathWithLeaderUrl('/logfwd/c1', leader)).toBe(`${leader}/api/v1/logfwd/c1`)
    expect(await fetchPathWithLeaderUrl('/logfwd/c1/nodes/pve1/retry', leader)).toBe(`${leader}/api/v1/logfwd/c1/nodes/pve1/retry`)
    expect(await fetchPathWithLeaderUrl('/logfwdx/c1', leader)).toBe('http://localhost:8080/api/v1/logfwdx/c1')
  })

  it('routes /metrics and /drs to the leader URL when set', async () => {
    const leader = 'http://127.0.0.1:8081'
    expect(await fetchPathWithLeaderUrl('/metrics', leader)).toBe(`${leader}/api/v1/metrics`)
    expect(await fetchPathWithLeaderUrl('/metrics/abc/history', leader)).toBe(`${leader}/api/v1/metrics/abc/history`)
    expect(await fetchPathWithLeaderUrl('/drs/status', leader)).toBe(`${leader}/api/v1/drs/status`)
    expect(await fetchPathWithLeaderUrl('/drs/recommendations?validate=true', leader)).toBe(`${leader}/api/v1/drs/recommendations?validate=true`)
  })

  it('routes /availability to the leader URL: it reads the latest metrics sample', async () => {
    const leader = 'http://127.0.0.1:8081'
    expect(await fetchPathWithLeaderUrl('/availability/current', leader)).toBe(`${leader}/api/v1/availability/current`)
    expect(await fetchPathWithLeaderUrl('/availability/query', leader)).toBe(`${leader}/api/v1/availability/query`)
    expect(await fetchPathWithLeaderUrl('/availability-other', leader)).toBe('http://localhost:8080/api/v1/availability-other')
  })

  it('keeps non-leader endpoints on the local orchestrator', async () => {
    const leader = 'http://127.0.0.1:8081'
    expect(await fetchPathWithLeaderUrl('/health', leader)).toBe('http://localhost:8080/api/v1/health')
    expect(await fetchPathWithLeaderUrl('/rolling-updates', leader)).toBe('http://localhost:8080/api/v1/rolling-updates')
    expect(await fetchPathWithLeaderUrl('/rules', leader)).toBe('http://localhost:8080/api/v1/rules')
    expect(await fetchPathWithLeaderUrl('/ha/cluster', leader)).toBe('http://localhost:8080/api/v1/ha/cluster')
  })

  it('falls back to the local orchestrator for /drs when no leader URL is set (non-HA)', async () => {
    expect(await fetchPathWithLeaderUrl('/drs/status', undefined)).toBe('http://localhost:8080/api/v1/drs/status')
  })
})

describe('replication engine wire contracts', () => {
  const body = { source_cluster: 'src', target_cluster: 'dst', storage_engine: 'zfs' as const, target_node: 'dr1', vm_ids: [100], tags: ['db'] }

  it('serializes SSH engine, target node and both selection modes', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ connected: true, checks: [{ source_node: 'pve1', target_node: 'dr1', ok: true }] }))
    const { getOrchestratorClient } = await import('./client')
    const result = await getOrchestratorClient().checkSSHConnectivity(body)
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(body)
    expect(result.data.checks?.[0].target_node).toBe('dr1')
  })

  it('serializes preflight engine and selection fields', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ checks: [] }))
    const { getOrchestratorClient } = await import('./client')
    const request = { ...body, target_pool: 'local-zfs', estimated_size_bytes: 1024 }
    await getOrchestratorClient().preflightReplication(request)
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(request)
  })

  it('encodes the complete snapshot identity in usage and deletion', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ used: 1024 }))
    const { getOrchestratorClient } = await import('./client')
    const client = getOrchestratorClient()
    await client.getSnapshotUsage('dst', 'rpool/data', 'vm-1-disk-0', 'mirror-1', 'zfs', 'dr1')
    expect(Object.fromEntries(new URL(fetchMock.mock.calls[0][0]).searchParams)).toEqual({ cluster: 'dst', pool: 'rpool/data', image: 'vm-1-disk-0', snap: 'mirror-1', storage_engine: 'zfs', node: 'dr1' })
    const items = [{ cluster_id: 'dst', pool: 'rpool/data', image: 'vm-1-disk-0', snapshot: 'mirror-1', storage_engine: 'zfs' as const, node: 'dr1' }]
    await client.deleteMirrorSnapshots(items)
    expect(fetchMock.mock.calls[1][0]).toContain('/replication/snapshots/delete')
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ items })
  })

  it('returns advertised engines from status', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ engines: ['rbd', 'zfs'] }))
    const { getOrchestratorClient } = await import('./client')
    expect((await getOrchestratorClient().getReplicationHealth()).data.engines).toEqual(['rbd', 'zfs'])
  })
})

describe('getVMDiskLatencySeries', () => {
  it('addresses the guest history endpoint with the optional window and step', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ step: 60, points: [] }))

    const { getOrchestratorClient } = await import('./client')
    const res = await getOrchestratorClient().getVMDiskLatencySeries('conn-a', 104, {
      from: '2026-09-08T14:00:00.000Z',
      to: '2026-09-08T15:00:00.000Z',
      step: 60,
    })

    expect(res.data).toEqual({ step: 60, points: [] })
    const [url] = fetchMock.mock.calls[0]
    expect(url).toBe(
      'http://localhost:8080/api/v1/metrics/conn-a/vms/104/disk-latency?from=2026-09-08T14%3A00%3A00.000Z&to=2026-09-08T15%3A00%3A00.000Z&step=60',
    )
  })

  it('sends no query string when nothing is narrowed down', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ step: 60, points: [] }))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().getVMDiskLatencySeries('conn-a', '104')

    const [url] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/metrics/conn-a/vms/104/disk-latency')
  })
})

describe('Emergency DR calls of the orchestrator client', () => {
  it('asks for the restore points of one guest, scoped to its job', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ vm_id: 103, restore_points: [] }))

    const { getOrchestratorClient } = await import('./client')
    const res = await getOrchestratorClient().getJobVMRestorePoints('job-1', 103)

    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:8080/api/v1/replication/jobs/job-1/vms/103/restore-points')
    expect(res.data.vm_id).toBe(103)
  })

  it('gives an emergency start the budget the whole sequence needs, not the 30s default', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'started' }))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().startDRVM({
      vm_id: 103, target_cluster: 'dst', replication_job_id: 'job-1', restore_point: 'mirror-1',
    })

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/replication/emergency/start-vm')
    expect(JSON.parse(init.body).restore_point).toBe('mirror-1')
  })

  it('carries the resume-replication choice of a stop', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'stopped' }))

    const { getOrchestratorClient } = await import('./client')
    await getOrchestratorClient().stopDRVM({
      vm_id: 103, target_cluster: 'dst', replication_job_id: 'job-1', resume_replication: false,
    })

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/replication/emergency/stop-vm')
    expect(JSON.parse(init.body).resume_replication).toBe(false)
  })
})

describe('per-guest Site Recovery calls (ui#943)', () => {
  it('posts each guest action to its own route and reads the execution log after a cursor', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}))
    const { getOrchestratorClient } = await import('./client')
    const client = getOrchestratorClient()

    await client.guestFailover('plan-1', 9943, { restore_point: 'mirror-1' })
    await client.guestFailback('plan-1', 9943)
    await client.guestFailbackCutover('plan-1', 9943)
    await client.guestFailbackCancel('plan-1', 9943)
    await client.getExecutionEvents('exec-1')
    await client.getExecutionEvents('exec-1', 12)

    const urls = fetchMock.mock.calls.map(c => String(c[0]))
    expect(urls[0]).toContain('/replication/plans/plan-1/guests/9943/failover')
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ restore_point: 'mirror-1' })
    expect(urls[1]).toContain('/replication/plans/plan-1/guests/9943/failback')
    expect(urls[2]).toContain('/replication/plans/plan-1/guests/9943/failback-cutover')
    expect(urls[3]).toContain('/replication/plans/plan-1/guests/9943/failback-cancel')
    expect(urls[4]).toMatch(/\/replication\/executions\/exec-1\/events$/)
    expect(urls[5]).toMatch(/\/replication\/executions\/exec-1\/events\?after=12$/)
  })
})

describe('restore drill schedules (roadmap#35)', () => {
  it('reads a 204 as no content instead of failing on an empty body', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 204, json: async () => { throw new SyntaxError('Unexpected end of JSON input') }, text: async () => '' })
    const { getOrchestratorClient } = await import('./client')
    const res = await getOrchestratorClient().deleteRestoreDrillSchedule('s-1')
    expect(res.data).toBeUndefined()
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:8080/api/v1/restore-drills/schedules/s-1')
    expect(init.method).toBe('DELETE')
  })

  it('refuses a schedule id that is not a plain identifier before any request', async () => {
    const { getOrchestratorClient, OrchestratorPathError } = await import('./client')
    expect(() => getOrchestratorClient().deleteRestoreDrillSchedule('s/1')).toThrow(OrchestratorPathError)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('maps every schedule call to its orchestrator route', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({}))
    const { getOrchestratorClient } = await import('./client')
    const c = getOrchestratorClient()
    const input = { name: 'n' } as any
    await c.listRestoreDrills(50, 100, 'sched-1')
    await c.listRestoreDrills()
    await c.listRestoreDrillSchedules(20, 40)
    await c.createRestoreDrillSchedule(input)
    await c.getRestoreDrillSchedule('s1')
    await c.updateRestoreDrillSchedule('s1', input)
    await c.runRestoreDrillSchedule('s1')
    const seen = fetchMock.mock.calls.map(([url, init]: any) => `${init.method} ${String(url).replace('http://localhost:8080/api/v1', '')}`)
    expect(seen).toEqual([
      'GET /restore-drills?limit=50&offset=100&schedule_id=sched-1',
      'GET /restore-drills?limit=20&offset=0',
      'GET /restore-drills/schedules?limit=20&offset=40',
      'POST /restore-drills/schedules',
      'GET /restore-drills/schedules/s1',
      'PUT /restore-drills/schedules/s1',
      'POST /restore-drills/schedules/s1/run',
    ])
  })
})

describe('Ceph history calls', () => {
  it('getCephHistory sends osds as a comma list only when given', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ points: [], slowest_osds: [] }))
    const { getOrchestratorClient } = await import('./client')
    const c = getOrchestratorClient()
    await c.getCephHistory('c1', { from: 'F', to: 'T', step: 60, top: 1, osds: [0, 4, 7] })
    await c.getCephHistory('c1', { from: 'F', to: 'T', step: 60 })
    const urls = fetchMock.mock.calls.map(([url]: any) => String(url).replace('http://localhost:8080/api/v1', ''))
    expect(urls[0]).toBe('/ceph/c1/history?from=F&to=T&step=60&top=1&osds=0%2C4%2C7')
    expect(urls[1]).toBe('/ceph/c1/history?from=F&to=T&step=60')
  })
})

describe('orchestratorRelay', () => {
  it('sends the method, the raw body and the headers, and returns the response untouched', async () => {
    getCurrentTenantIdMock.mockResolvedValue('t-1')
    getPrincipalMock.mockResolvedValue({ principal: { kind: 'session', userId: 'u1', userEmail: 'a@b.c' } })
    fetchMock.mockResolvedValue(new Response('{"version":4}', { status: 409 }))
    const { orchestratorRelay } = await import('./client')

    const res = await orchestratorRelay('/microseg/c1/zones/z1', { method: 'DELETE', body: '{"version":3}' })

    expect(res.status).toBe(409)
    expect(await res.text()).toBe('{"version":4}')
    const [url, init] = fetchMock.mock.calls[0]

    expect(url).toBe('http://localhost:8080/api/v1/microseg/c1/zones/z1')
    expect(init.method).toBe('DELETE')
    expect(init.body).toBe('{"version":3}')
    expect(init.headers['Content-Type']).toBe('application/json')
    expect(init.headers['X-Tenant-ID']).toBe('t-1')
    expect(init.headers['X-ProxCenter-Actor-Id']).toBe('u1')
    expect(init.headers['X-ProxCenter-Actor-Email']).toBe('a@b.c')
  })

  it('refuses a path that would be re-interpreted, before any call', async () => {
    const { orchestratorRelay, OrchestratorPathError } = await import('./client')

    await expect(orchestratorRelay('/microseg/../drs')).rejects.toBeInstanceOf(OrchestratorPathError)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('tags a refused connection as ORCHESTRATOR_UNAVAILABLE', async () => {
    fetchMock.mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))
    const { orchestratorRelay } = await import('./client')

    await expect(orchestratorRelay('/microseg/c1/policy')).rejects.toMatchObject({ code: 'ORCHESTRATOR_UNAVAILABLE' })
  })

  it('sends the server API key', async () => {
    const orig = process.env.ORCHESTRATOR_API_KEY

    process.env.ORCHESTRATOR_API_KEY = 'srv-key'
    vi.resetModules()
    try {
      fetchMock.mockResolvedValue(new Response('{}', { status: 200 }))
      const { orchestratorRelay } = await import('./client')

      await orchestratorRelay('/microseg/c1/policy')
      expect(fetchMock.mock.calls[0][1].headers['X-API-Key']).toBe('srv-key')
    } finally {
      if (orig === undefined) delete process.env.ORCHESTRATOR_API_KEY
      else process.env.ORCHESTRATOR_API_KEY = orig
      vi.resetModules()
    }
  })

  it('aborts the fetch when the caller signal fires, and when it already fired', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }))
    const { orchestratorRelay } = await import('./client')
    const caller = new AbortController()

    await orchestratorRelay('/microseg/c1/policy', { signal: caller.signal })
    const sent = fetchMock.mock.calls[0][1].signal as AbortSignal

    expect(sent.aborted).toBe(false)
    caller.abort()
    expect(sent.aborted).toBe(true)

    await orchestratorRelay('/microseg/c1/policy', { signal: caller.signal })
    expect((fetchMock.mock.calls[1][1].signal as AbortSignal).aborted).toBe(true)
  })

  it('leaves no listener on the caller signal, whether the call answered or failed', async () => {
    const { getEventListeners } = await import('node:events')
    const { orchestratorFetch, orchestratorRelay } = await import('./client')
    const caller = new AbortController()

    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }))
    await orchestratorRelay('/microseg/c1/policy', { signal: caller.signal })
    fetchMock.mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))
    await expect(orchestratorRelay('/microseg/c1/policy', { signal: caller.signal })).rejects.toMatchObject({ code: 'ORCHESTRATOR_UNAVAILABLE' })
    fetchMock.mockResolvedValueOnce(jsonResponse({ clusters: [] }))
    await orchestratorFetch('/microseg/c1/clusters', { signal: caller.signal })
    fetchMock.mockResolvedValueOnce(textErrorResponse(500, 'boom'))
    await expect(orchestratorFetch('/microseg/c1/clusters', { signal: caller.signal })).rejects.toThrow('Orchestrator 500')

    expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0)
  })

  it('still aborts the answer being read when the caller goes away after the headers came', async () => {
    let bodySignal: AbortSignal | undefined
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      bodySignal = init.signal as AbortSignal
      return new Response('{}', { status: 200 })
    })
    const { orchestratorRelay } = await import('./client')
    const caller = new AbortController()

    await orchestratorRelay('/microseg/c1/policy', { signal: caller.signal })
    expect(bodySignal?.aborted).toBe(false)
    caller.abort()
    expect(bodySignal?.aborted).toBe(true)
  })

  it('adds the headers a caller gives, never in place of the server ones', async () => {
    getCurrentTenantIdMock.mockResolvedValue('t-1')
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }))
    const { orchestratorRelay } = await import('./client')

    await orchestratorRelay('/microseg/c1/policy', { headers: { 'X-Microseg-Clusters': 'c1,c2', 'X-Tenant-ID': 't-9' } })
    const { headers } = fetchMock.mock.calls[0][1]

    expect(headers['X-Microseg-Clusters']).toBe('c1,c2')
    expect(headers['X-Tenant-ID']).toBe('t-1')
  })
})

describe('the body of an orchestrator call', () => {
  it('leaves with one spelling of each field, or not at all', async () => {
    fetchMock.mockReset().mockResolvedValue(new Response('{}', { status: 200 }))
    const { orchestratorFetch, parseOrchestratorError } = await import('./client')

    const error = await orchestratorFetch('/drs/settings', { method: 'PUT', body: { mode: 'manual', Mode: 'automatic' } }).catch((e: unknown) => e)
    expect(parseOrchestratorError(error)?.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()

    await orchestratorFetch('/drs/settings', { method: 'PUT', body: { cluster_modes: { c1: 'manual', C1: 'automatic' } } })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

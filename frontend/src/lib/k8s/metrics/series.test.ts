import { beforeEach, describe, expect, it, vi } from 'vitest'

const { resolveMock, rangeMock, queryMock, api } = vi.hoisted(() => ({
  resolveMock: vi.fn(), rangeMock: vi.fn(), queryMock: vi.fn(),
  api: {
    readNamespacedPod: vi.fn(), readNamespacedDeployment: vi.fn(), readNamespacedStatefulSet: vi.fn(), readNamespacedDaemonSet: vi.fn(),
    readNamespacedJob: vi.fn(), readNamespacedCronJob: vi.fn(), listNamespacedReplicaSet: vi.fn(), listNamespacedJob: vi.fn(), listNamespacedPod: vi.fn(),
  },
}))
vi.mock('./client', async importOriginal => ({
  ...(await importOriginal<typeof import('./client')>()),
  resolveSource: (...a: unknown[]) => resolveMock(...a),
  promRange: (...a: unknown[]) => rangeMock(...a),
  promQuery: (...a: unknown[]) => queryMock(...a),
}))
vi.mock('@/lib/k8s/server/client', () => ({ buildKubeClient: () => ({ ok: true, makeApiClient: () => api }) }))

import { podSeries, topPods, workloadSeries } from './series'

const input = { clusterId: 'c1', credentialVersion: 1, server: 'https://k', cred: { type: 'token' as const, value: 't' } }
const source = { kind: 'service', id: 's', kc: {}, target: { namespace: 'm', service: 'p', port: 9090 } }
const matrix = (rows: { metric: Record<string, string>; values: [number, string][] }[]) => ({ ok: true, result: rows })
const now = 1_700_000_000_000
const nowS = now / 1000

beforeEach(() => {
  resolveMock.mockReset().mockResolvedValue({ ok: true, source })
  rangeMock.mockReset().mockResolvedValue(matrix([]))
  queryMock.mockReset().mockResolvedValue({ ok: true, result: [] })
  for (const f of Object.values(api)) f.mockReset()
})

const container = (name: string, requests: Record<string, string> = {}, limits: Record<string, string> = {}) => ({ name, resources: { requests, limits } })

describe('podSeries', () => {
  it('gives CPU and memory per container, with requests, limits and the marks', async () => {
    api.readNamespacedPod.mockResolvedValue({
      metadata: { name: 'web-1', namespace: 'shop' },
      spec: { containers: [container('app', { cpu: '250m', memory: '128Mi' }, { memory: '256Mi' })] },
      status: { containerStatuses: [{ name: 'app', lastState: { terminated: { reason: 'OOMKilled', finishedAt: new Date(now - 600_000).toISOString() } } }] },
    })
    rangeMock.mockImplementation(async (_s: unknown, q: string) => {
      if (q.includes('container_cpu_usage_seconds_total') && q.startsWith('sum by (container)')) return matrix([{ metric: { container: 'app' }, values: [[1, '0.1'], [2, '0.2']] }])
      if (q.includes('container_memory_working_set_bytes')) return matrix([{ metric: { container: 'app' }, values: [[1, '100'], [2, '120']] }])
      if (q.includes('container_oom_events_total')) return matrix([{ metric: { pod: 'web-1', container: 'app' }, values: [[nowS - 100, '1']] }])
      return matrix([])
    })
    // Instances of the period: app started before it, then twice in it (two restarts); side once (its first start).
    queryMock.mockImplementation(async (_s: unknown, q: string) => (q.includes('container_start_time_seconds')
      ? { ok: true, result: [
        { metric: { pod: 'web-1', container: 'app', id: 'a' }, value: [nowS, String(nowS - 7200)] },
        { metric: { pod: 'web-1', container: 'app', id: 'c' }, value: [nowS, String(nowS - 300)] },
        { metric: { pod: 'web-1', container: 'app', id: 'b' }, value: [nowS, String(nowS - 900)] },
        { metric: { pod: 'web-1', container: 'side', id: 'd' }, value: [nowS, String(nowS - 1200)] },
      ] }
      : { ok: true, result: [] }))
    const r = await podSeries(input, null, 'shop', 'web-1', '1h', now)
    expect(r.error).toBeUndefined()
    expect(r.cpu).toEqual([{ name: 'app', points: [[1, 0.1], [2, 0.2]] }])
    expect(r.memory[0].points[1]).toEqual([2, 120])
    expect(r.requests).toEqual({ app: { cpu: 0.25, memory: 128 * 2 ** 20 } })
    expect(r.limits).toEqual({ app: { memory: 256 * 2 ** 20 } })
    expect(r.restarts).toEqual([{ at: nowS - 900, pod: 'web-1', container: 'app' }, { at: nowS - 300, pod: 'web-1', container: 'app' }])
    // cAdvisor's counter and the last end read on the pod, together.
    expect(r.ooms).toEqual([{ at: nowS - 600, pod: 'web-1', container: 'app' }, { at: nowS - 100, pod: 'web-1', container: 'app' }])
  })

  it('shows the curves when the marks cannot be read', async () => {
    api.readNamespacedPod.mockResolvedValue({ metadata: { name: 'web-1', namespace: 'shop' }, spec: { containers: [container('app')] }, status: {} })
    rangeMock.mockImplementation(async (_s: unknown, q: string) => (q.includes('start_time') || q.includes('oom') ? { ok: false, error: 'bad_answer' } : matrix([{ metric: { container: 'app' }, values: [[1, '1']] }])))
    queryMock.mockResolvedValue({ ok: false, error: 'bad_answer' })
    const r = await podSeries(input, null, 'shop', 'web-1', '1h', now)
    expect(r.error).toBeUndefined()
    expect(r.cpu).toHaveLength(1)
    expect(r.restarts).toEqual([])
    expect(r.ooms).toEqual([])
  })

  it('passes the source or query failure on', async () => {
    resolveMock.mockResolvedValue({ ok: false, error: 'no_prometheus' })
    expect((await podSeries(input, null, 'shop', 'web-1', '1h', now)).error).toBe('no_prometheus')
    resolveMock.mockResolvedValue({ ok: true, source })
    api.readNamespacedPod.mockResolvedValue({ metadata: {}, spec: { containers: [] }, status: {} })
    rangeMock.mockResolvedValue({ ok: false, error: 'timeout' })
    expect((await podSeries(input, null, 'shop', 'web-1', '1h', now)).error).toBe('timeout')
  })
})

describe('workloadSeries', () => {
  const rs = (name: string, uid: string, created: string) => ({ metadata: { name, creationTimestamp: created, ownerReferences: [{ kind: 'Deployment', uid }] } })

  it('follows a Deployment through its ReplicaSets and totals what it asks', async () => {
    api.readNamespacedDeployment.mockResolvedValue({ metadata: { uid: 'd1', name: 'web' }, spec: { replicas: 3, template: { spec: { containers: [container('app', { cpu: '100m', memory: '64Mi' })] } } } })
    api.listNamespacedReplicaSet.mockResolvedValue({ items: [rs('web-aaa', 'd1', '2026-12-01T00:00:00Z'), rs('web-bbb', 'd1', '2026-12-02T00:00:00Z'), rs('api-ccc', 'other', '2026-12-02T00:00:00Z')] })
    const r = await workloadSeries(input, null, 'deployment', 'shop', 'web', '6h', now)
    const sumQuery = rangeMock.mock.calls.find(c => String(c[1]).startsWith('sum(rate'))![1]
    expect(sumQuery).toContain('pod=~"(web-bbb-|web-aaa-)')
    expect(r.requestedTotal).toEqual({ cpu: 0.3, memory: 3 * 64 * 2 ** 20 })
    expect(r.olderRevisions).toBe(false)
  })

  const rev = (name: string, revision: string) => ({ metadata: { name, creationTimestamp: new Date('2026-12-01T00:00:00Z'), annotations: { 'deployment.kubernetes.io/revision': revision }, ownerReferences: [{ kind: 'Deployment', uid: 'd1' }] } })

  it('says older revisions are gone only when the first revision kept is not the first one', async () => {
    api.readNamespacedDeployment.mockResolvedValue({ metadata: { uid: 'd1' }, spec: { replicas: 1, selector: { matchLabels: { app: 'web' } }, template: { spec: { containers: [] } } } })
    api.listNamespacedReplicaSet.mockResolvedValue({ items: [rev('web-a', '1'), rev('web-b', '2'), rev('web-c', '3')] })
    expect((await workloadSeries(input, null, 'deployment', 'shop', 'web', '1h', now)).olderRevisions).toBe(false)
    api.listNamespacedReplicaSet.mockResolvedValue({ items: [rev('web-d', '4'), rev('web-e', '5')] })
    expect((await workloadSeries(input, null, 'deployment', 'shop', 'web', '6h', now)).olderRevisions).toBe(true)
  })

  it('lists only the Deployment\'s ReplicaSets, and keeps the 50 newest by date', async () => {
    api.readNamespacedDeployment.mockResolvedValue({ metadata: { uid: 'd1' }, spec: { replicas: 1, selector: { matchLabels: { app: 'web', tier: 'front' } }, template: { spec: { containers: [] } } } })
    // Dates as the client returns them: Date objects, not strings.
    const many = Array.from({ length: 60 }, (_, i) => ({ metadata: { name: `web-r${i}`, creationTimestamp: new Date(Date.UTC(2026, 0, 1 + i)), ownerReferences: [{ uid: 'd1' }] } }))
    api.listNamespacedReplicaSet.mockResolvedValue({ items: many })
    await workloadSeries(input, null, 'deployment', 'shop', 'web', '1h', now)
    expect(api.listNamespacedReplicaSet.mock.calls[0][0]).toMatchObject({ namespace: 'shop', labelSelector: 'app=web,tier=front' })
    const q = String(rangeMock.mock.calls.find(c => String(c[1]).startsWith('sum(rate'))![1])
    expect(q).toContain('web-r59-')
    expect(q).toContain('web-r10-')
    expect(q).not.toContain('web-r9-')
  })

  it('reads an indexed Job with its index, a plain one without', async () => {
    api.readNamespacedJob.mockResolvedValue({ metadata: { uid: 'j1' }, spec: { completionMode: 'Indexed', selector: { matchLabels: { 'job-name': 'shard' } }, template: { spec: { containers: [] } } } })
    await workloadSeries(input, null, 'job', 'shop', 'shard', '1h', now)
    expect(String(rangeMock.mock.calls[0][1])).toContain('shard-[0-9-]*')
  })

  it('marks one out-of-memory kill once, from cAdvisor\'s counter or the pods\' last end', async () => {
    api.readNamespacedStatefulSet.mockResolvedValue({ metadata: { uid: 's1' }, spec: { replicas: 1, selector: { matchLabels: { app: 'db' } }, template: { spec: { containers: [] } } } })
    // The counter is positive at every step its window covers: one kill, three steps.
    rangeMock.mockImplementation(async (_s: unknown, q: string) => (q.includes('container_oom_events_total')
      ? matrix([{ metric: { pod: 'db-0', container: 'pg' }, values: [[nowS - 600, '1'], [nowS - 585, '1'], [nowS - 570, '1']] }])
      : matrix([])))
    api.listNamespacedPod.mockResolvedValue({ items: [
      { metadata: { name: 'db-0' }, status: { containerStatuses: [{ name: 'pg', lastState: { terminated: { reason: 'OOMKilled', finishedAt: new Date((nowS - 610) * 1000).toISOString() } } }] } },
      { metadata: { name: 'db-1' }, status: { containerStatuses: [{ name: 'pg', lastState: { terminated: { reason: 'OOMKilled', finishedAt: new Date((nowS - 100) * 1000).toISOString() } } }] } },
    ] })
    const r = await workloadSeries(input, null, 'statefulset', 'shop', 'db', '1h', now)
    expect(api.listNamespacedPod.mock.calls[0][0]).toMatchObject({ namespace: 'shop', labelSelector: 'app=db' })
    expect(r.ooms).toEqual([{ at: nowS - 610, pod: 'db-0', container: 'pg' }, { at: nowS - 100, pod: 'db-1', container: 'pg' }])
  })

  it('answers empty, without querying, for a Deployment that owns nothing', async () => {
    api.readNamespacedDeployment.mockResolvedValue({ metadata: { uid: 'd1' }, spec: { replicas: 0, template: { spec: { containers: [] } } } })
    api.listNamespacedReplicaSet.mockResolvedValue({ items: [] })
    const r = await workloadSeries(input, null, 'deployment', 'shop', 'web', '1h', now)
    expect(r.error).toBeUndefined()
    expect(r.cpuSum).toEqual([])
    expect(rangeMock).not.toHaveBeenCalled()
  })

  it('keeps the 20 hungriest pods and folds the rest into others', async () => {
    api.readNamespacedStatefulSet.mockResolvedValue({ metadata: { uid: 's1' }, spec: { replicas: 25, template: { spec: { containers: [] } } } })
    const pods = Array.from({ length: 25 }, (_, i) => ({ metric: { pod: `db-${i}` }, values: [[1, String(i)]] as [number, string][] }))
    rangeMock.mockImplementation(async (_s: unknown, q: string) => (q.startsWith('sum by (pod)') ? matrix(pods) : matrix([])))
    const r = await workloadSeries(input, null, 'statefulset', 'shop', 'db', '1h', now)
    expect(r.cpuByPod).toHaveLength(21)
    expect(r.cpuByPod[0].name).toBe('db-24')
    expect(r.cpuByPod[20]).toEqual({ name: 'others', points: [[1, 0 + 1 + 2 + 3 + 4]] })
  })
})

describe('topPods', () => {
  it('ranks the pods by CPU and by memory', async () => {
    queryMock.mockImplementation(async (_s: unknown, q: string) => ({ ok: true, result: [{ metric: { namespace: 'shop', pod: q.includes('cpu') ? 'busy' : 'fat' }, value: [0, '2'] }] }))
    expect(await topPods(input, null)).toEqual({ cpu: [{ namespace: 'shop', pod: 'busy', value: 2 }], memory: [{ namespace: 'shop', pod: 'fat', value: 2 }] })
  })
})

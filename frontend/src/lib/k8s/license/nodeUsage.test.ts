import { describe, it, expect, beforeEach, beforeAll, afterAll, vi, afterEach } from 'vitest'
import { prisma } from '@/lib/db/prisma'
import { _impl as licenseImpl } from '@/lib/auth/requireEnterprise'
import { createCluster, createClusterForRun, persistHealth } from '@/lib/k8s/repository'
import { k8sNodeUsage, k8sNodeQuotaFigures, withK8sNodeQuota, runNodesOf, clusterNodesOf, _usage } from './nodeUsage'

const cred = {
  apiServerUrl: 'https://10.0.0.1:6443', caDataPem: 'CA', insecureSkipTlsVerify: false,
  credentialType: 'token' as const, credential: 'secret-token', contextName: 'ctx',
}

const originalSecret = process.env.APP_SECRET
beforeAll(() => { process.env.APP_SECRET = 'k8s-node-usage-test-secret' })
afterAll(() => {
  if (originalSecret === undefined) delete process.env.APP_SECRET
  else process.env.APP_SECRET = originalSecret
})

beforeEach(async () => {
  await prisma.kubernetesClusterNode.deleteMany({})
  await prisma.kubernetesCluster.deleteMany({})
})
afterEach(() => { vi.restoreAllMocks() })

// Raw SQL reaches the orchestrator's tables through the connection's search
// path, which in this test database is a shared schema that may hold real
// runs: every count here stubs them, except the smoke test of the read.
const noOrchestrator = () => vi.spyOn(_usage, 'readOrchestrator').mockResolvedValue({ indexed: new Map(), runs: [] })
beforeEach(() => { noOrchestrator() })

function licenseWith(quantity: number | undefined, options = ['kubernetes']) {
  vi.spyOn(licenseImpl, 'getServerLicense').mockResolvedValue({
    enterprise: true, edition: 'enterprise', licensed: true, expired: false, features: [], options,
    optionQuantities: quantity === undefined ? {} : { kubernetes: quantity }, resolved: true,
  })
}

describe('k8sNodeUsage', () => {
  it('adds up the nodes of every cluster, all tenants together', async () => {
    const a = await createCluster('t1', { name: 'a', distro: 'k3s', source: 'imported', cred })
    const b = await createCluster('t2', { name: 'b', distro: 'k3s', source: 'imported', cred })
    await persistHealth('t1', a, { state: 'healthy', nodesReady: 3, nodesTotal: 3 })
    await persistHealth('t2', b, { state: 'healthy', nodesReady: 5, nodesTotal: 5 })
    expect(await k8sNodeUsage()).toBe(8)
  })
  it('keeps the last known count of a cluster read unreachable', async () => {
    const a = await createCluster('t1', { name: 'a', distro: 'k3s', source: 'imported', cred })
    await persistHealth('t1', a, { state: 'healthy', nodesReady: 4, nodesTotal: 4 })
    await persistHealth('t1', a, { state: 'unreachable' })
    expect(await k8sNodeUsage()).toBe(4)
  })
  it('a detached run is not counted yet: registering it counts all its nodes', async () => {
    vi.spyOn(_usage, 'readOrchestrator').mockResolvedValue({
      indexed: new Map(),
      runs: [{ id: 'kept', status: 'completed', request: JSON.stringify({ controlPlane: [{}], workers: [{}] }), scaling: null, detached: true }],
    })
    expect(await runNodesOf(prisma, 'kept')).toBe(0)
  })
  it('reads detached_at through the row, so a database without the column reads every run as attached', async () => {
    vi.mocked(_usage.readOrchestrator).mockRestore()
    vi.spyOn(_usage, 'orchestratorTables').mockResolvedValue({ objects: true, runs: true })
    const db = { $queryRaw: vi.fn(async (strings: TemplateStringsArray) => strings.join('?').includes('provisioning_runs')
      ? [{ id: 'a', status: 'completed', request: null, scaling: null, detached: '2026-12-11T10:00:00Z' }, { id: 'b', status: 'completed', request: null, scaling: null, detached: null }]
      : []) } as any
    const read = await _usage.readOrchestrator(db, [])
    expect(read.runs.map(r => [r.id, r.detached])).toEqual([['a', true], ['b', false]])
    expect(db.$queryRaw.mock.calls.some(([q]: [TemplateStringsArray]) => q.join('?').includes("to_jsonb(r) ->> 'detached_at'"))).toBe(true)
  })
  it('a cluster never read counts 0, and an unknown run 0', async () => {
    await createCluster('t1', { name: 'never-read', distro: 'generic', source: 'imported', cred })
    expect(await k8sNodeUsage()).toBe(0)
    expect(await runNodesOf(prisma, 'run-x')).toBe(0)
  })
  it('reads the orchestrator tables when they exist', async () => {
    vi.mocked(_usage.readOrchestrator).mockRestore()
    vi.spyOn(_usage, 'orchestratorTables').mockResolvedValue({ objects: true, runs: true })
    // This test database may lack them: stand them in with empty answers.
    const db = { $queryRaw: vi.fn(async () => []) } as any
    const read = await _usage.readOrchestrator(db, ['run-that-does-not-exist'])
    expect(read.indexed).toBeInstanceOf(Map)
    expect(read.runs).toEqual([])
    expect(db.$queryRaw).toHaveBeenCalledTimes(2)
  })
  it('refuses to count when an orchestrator table is missing (fail closed, as the orchestrator)', async () => {
    vi.mocked(_usage.readOrchestrator).mockRestore()
    for (const tables of [{ objects: false, runs: true }, { objects: true, runs: false }]) {
      vi.spyOn(_usage, 'orchestratorTables').mockResolvedValue(tables)
      await expect(_usage.readOrchestrator(prisma, [])).rejects.toThrow(/orchestrator table/)
    }
  })
  it('counts with the orchestrator rule: swept nodes and runs from its tables', async () => {
    const a = await createCluster('t1', { name: 'a', distro: 'k3s', source: 'imported', cred })
    await persistHealth('t1', a, { state: 'healthy', nodesReady: 2, nodesTotal: 2 })
    vi.spyOn(_usage, 'readOrchestrator').mockResolvedValue({
      indexed: new Map([[a, 4]]),
      runs: [{ id: 'r1', status: 'running', request: JSON.stringify({ controlPlane: [{}], workers: [{}, {}] }), scaling: null }],
    })
    expect(await k8sNodeUsage()).toBe(4 + 3)
  })
})

/** A write that registers `nodes` Kubernetes nodes, inside the quota transaction. */
const registerNodes = (name: string, nodes: number) => async (tx: any) => {
  const row = await tx.kubernetesCluster.create({ data: {
    tenantId: 't1', name, apiServerUrl: 'https://x:6443', credentialEnc: 'x', credentialType: 'token',
    healthDetail: { nodesTotal: nodes },
  } })
  return row.id as string
}

describe('withK8sNodeQuota', () => {
  it('writes an addition within the quantity', async () => {
    licenseWith(10)
    const r = await withK8sNodeQuota(3, registerNodes('a', 3))
    expect(r).toEqual({ ok: true, value: expect.any(String) })
    expect(await k8sNodeUsage()).toBe(3)
  })
  it('refuses with the contract body when the total would pass the quantity, and writes nothing', async () => {
    licenseWith(10)
    const a = await createCluster('t1', { name: 'a', distro: 'k3s', source: 'imported', cred })
    await persistHealth('t1', a, { state: 'healthy', nodesReady: 8, nodesTotal: 8 })
    const r = await withK8sNodeQuota(3, registerNodes('b', 3))
    expect(r.ok).toBe(false)
    const res = (r as { response: Response }).response
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'K8S_NODE_QUOTA', licensed: 10, used: 8, requested: 3 })
    expect(await prisma.kubernetesCluster.count()).toBe(1)
  })
  it('a missing quantity allows no node', async () => {
    licenseWith(undefined)
    const r = await withK8sNodeQuota(1, registerNodes('a', 1))
    expect(await (r as { response: Response }).response.json()).toEqual({ error: 'K8S_NODE_QUOTA', licensed: 0, used: 0, requested: 1 })
  })
  it('never refuses adding nothing', async () => {
    licenseWith(0)
    expect((await withK8sNodeQuota(0, registerNodes('a', 0))).ok).toBe(true)
  })
  it('computes what is requested inside the transaction', async () => {
    licenseWith(2)
    const requested = vi.fn(async () => 3)
    const r = await withK8sNodeQuota(requested, registerNodes('a', 3))
    expect(requested).toHaveBeenCalled()
    expect((r as { response: Response }).response.status).toBe(403)
  })
  it('answers 503 when the license could not be read (never a 403 licensed 0)', async () => {
    vi.spyOn(licenseImpl, 'getServerLicense').mockResolvedValue({
      enterprise: false, edition: 'community', licensed: false, expired: false, features: [], options: [], optionQuantities: {}, resolved: false,
    })
    const r = await withK8sNodeQuota(1, registerNodes('a', 1))
    const res = (r as { response: Response }).response
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'the Kubernetes nodes in use cannot be counted', code: 'k8s_node_count_unavailable' })
  })
  it('answers 503 when the lock itself fails (database error)', async () => {
    licenseWith(10)
    vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ $executeRaw: () => Promise.reject(new Error('connection lost')) })) as any)
    const r = await withK8sNodeQuota(1, registerNodes('a', 1))
    expect((r as { response: Response }).response.status).toBe(503)
  })
  it('refuses with 503 when the nodes in use cannot be counted', async () => {
    licenseWith(10)
    vi.spyOn(_usage, 'readOrchestrator').mockRejectedValue(new Error('db down'))
    const r = await withK8sNodeQuota(1, registerNodes('a', 1))
    const res = (r as { response: Response }).response
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'the Kubernetes nodes in use cannot be counted', code: 'k8s_node_count_unavailable' })
    expect(await prisma.kubernetesCluster.count()).toBe(0)
  })
  it('serializes concurrent additions on the advisory lock: one passes, the other is refused', async () => {
    licenseWith(3)
    const results = await Promise.all([withK8sNodeQuota(2, registerNodes('a', 2)), withK8sNodeQuota(2, registerNodes('b', 2))])
    expect(results.filter(r => r.ok)).toHaveLength(1)
    expect(await k8sNodeUsage()).toBe(2)
  })
})

describe('clusterNodesOf', () => {
  it('counts one cluster as the orchestrator does: the highest of its health, swept and run figures', async () => {
    const a = await createCluster('t1', { name: 'a', distro: 'k3s', source: 'deployed', cred, provisioningRunId: 'run-a' })
    await persistHealth('t1', a, { state: 'healthy', nodesReady: 2, nodesTotal: 2 })
    expect(await clusterNodesOf(prisma, a)).toBe(2)
    vi.mocked(_usage.readOrchestrator).mockResolvedValue({
      indexed: new Map([[a, 3]]),
      runs: [
        { id: 'run-a', status: 'completed', request: JSON.stringify({ controlPlane: [{}], workers: [{}, {}, {}] }), scaling: null },
        { id: 'run-other', status: 'running', request: JSON.stringify({ controlPlane: [{}] }), scaling: null },
      ],
    })
    expect(await clusterNodesOf(prisma, a)).toBe(4)
    expect(await clusterNodesOf(prisma, 'missing')).toBe(0)
  })
})

describe('registration of a run under the quota lock', () => {
  it('two concurrent registrations of the same run create one cluster; the other finds it', async () => {
    licenseWith(10)
    const register = () => withK8sNodeQuota(0, tx => createClusterForRun('t1', { name: 'dep', distro: 'talos', source: 'deployed', cred, provisioningRunId: 'run-1' }, tx))
    const [a, b] = await Promise.all([register(), register()])
    const values = [a, b].map(r => (r as { value: { id: string; created: boolean } }).value)
    expect(values.filter(v => v.created)).toHaveLength(1)
    expect(values[0].id).toBe(values[1].id)
    expect(await prisma.kubernetesCluster.count({ where: { provisioningRunId: 'run-1' } })).toBe(1)
  })
})

describe('k8sNodeQuotaFigures', () => {
  it('gives the quantity and the nodes in use', async () => {
    licenseWith(50)
    const a = await createCluster('t1', { name: 'a', distro: 'k3s', source: 'imported', cred })
    await persistHealth('t1', a, { state: 'healthy', nodesReady: 6, nodesTotal: 6 })
    expect(await k8sNodeQuotaFigures()).toEqual({ licensed: 50, used: 6 })
  })
  it('the quantity is 0 without the option, whatever the key says', async () => {
    licenseWith(50, [])
    expect((await k8sNodeQuotaFigures()).licensed).toBe(0)
  })
})

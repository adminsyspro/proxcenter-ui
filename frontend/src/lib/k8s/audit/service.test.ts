import { describe, it, expect, vi, beforeEach } from 'vitest'

const { collectMock, db } = vi.hoisted(() => ({ collectMock: vi.fn(), db: { findMany: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() } }))
vi.mock('../server/auditCollect', () => ({ collectClusterInventory: (...a: any[]) => collectMock(...a) }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { kubernetesRiskAcceptance: db } }))
const { settingMock } = vi.hoisted(() => ({ settingMock: vi.fn() }))
vi.mock('@/lib/db/settings', () => ({ getSetting: (...a: any[]) => settingMock(...a) }))

import { auditCluster, auditView, frameworkAssessments, frameworkAssessment, clearAuditCache, checkRefs, listClusterAcceptances, acceptClusterRisk, revokeClusterRisk, AUDIT_TTL_MS, REFRESH_FLOOR_MS } from './service'
import { K8S_CHECK_IDS } from './checks'

const input: any = { clusterId: 'c1', credentialVersion: 2 }
const inventory = { workloads: [], namespaces: [{ name: 'web', labels: {} }], networkPolicyNamespaces: [], serviceAccounts: [], roles: [], bindings: [], truncated: ['pods'] }

beforeEach(() => {
  clearAuditCache()
  collectMock.mockReset().mockResolvedValue({ ok: true, value: inventory })
  settingMock.mockReset().mockResolvedValue(null)
  for (const fn of Object.values(db)) fn.mockReset()
})

describe('auditCluster', () => {
  it('does not cache a collection judged before the cache was cleared (the setting changed meanwhile)', async () => {
    let finish!: (v: unknown) => void
    collectMock.mockImplementationOnce(() => new Promise(r => { finish = r }))
    const first = auditCluster('t1', input)
    await vi.waitFor(() => expect(collectMock).toHaveBeenCalledTimes(1))
    clearAuditCache()
    finish({ ok: true, value: inventory })
    await first
    await auditCluster('t1', input)
    expect(collectMock).toHaveBeenCalledTimes(2)
  })

  it('runs the active NodeRestriction test only when the provider allowed it', async () => {
    await auditCluster('t1', input)
    expect(collectMock).toHaveBeenLastCalledWith(input, { activeProbe: false })
    expect(settingMock).toHaveBeenCalledWith('k8s.audit.nodeRestrictionProbe')
    clearAuditCache()
    settingMock.mockResolvedValue(true)
    await auditCluster('t1', input)
    expect(collectMock).toHaveBeenLastCalledWith(input, { activeProbe: true })
    clearAuditCache()
    settingMock.mockRejectedValue(new Error('db down'))
    await auditCluster('t1', input)
    expect(collectMock).toHaveBeenLastCalledWith(input, { activeProbe: false })
  })

  it('collects once, serves the cache 5 min, rereads on refresh past 30 s', async () => {
    const a = await auditCluster('t1', input, false, 1_000)
    expect('checks' in a && a.checks).toHaveLength(K8S_CHECK_IDS.length)
    await auditCluster('t1', input, false, 1_000 + AUDIT_TTL_MS - 1)
    await auditCluster('t1', input, true, 1_000 + REFRESH_FLOOR_MS - 1)
    expect(collectMock).toHaveBeenCalledTimes(1)
    await auditCluster('t1', input, true, 1_000 + REFRESH_FLOOR_MS + 1)
    expect(collectMock).toHaveBeenCalledTimes(2)
    await auditCluster('t2', input, false, 1_000)
    expect(collectMock).toHaveBeenCalledTimes(3)
  })
  it('shares one collection between concurrent reads and caches no failure', async () => {
    await Promise.all([auditCluster('t1', input), auditCluster('t1', input)])
    expect(collectMock).toHaveBeenCalledTimes(1)
    clearAuditCache()
    collectMock.mockResolvedValueOnce({ ok: false, errorCode: 'forbidden' })
    expect(await auditCluster('t1', input)).toEqual({ errorCode: 'forbidden' })
    collectMock.mockResolvedValueOnce({ ok: false })
    expect(await auditCluster('t1', input)).toEqual({ errorCode: 'unreachable' })
  })
})

describe('auditView', () => {
  it('applies acceptances, scores, sets the checks against each framework', async () => {
    const entry = await auditCluster('t1', input)
    if ('errorCode' in entry) throw new Error('no entry')
    const plain = auditView(entry, [])
    const np = plain.checks.find(c => c.id === 'k8s_network_policies')!
    expect(np.status).toBe('fail')
    const accepted = auditView(entry, [{ checkId: 'k8s_network_policies', justification: 'flat lab network', acceptedBy: 'a@b', acceptedAt: new Date(), expiresAt: null }])
    expect(accepted.checks.find(c => c.id === 'k8s_network_policies')).toMatchObject({ status: 'accepted', rawStatus: 'fail' })
    expect(accepted.summary.score).toBeGreaterThan(plain.summary.score)
    expect(plain.frameworks.map(f => f.id)).toEqual(['nist-800-53-r5', 'nist-800-171-r3', 'cmmc-l2', 'iso-27001-2022', 'cis-controls-v8-1', 'cis-kubernetes'])
    expect(plain.frameworks[0].assessed).toBeGreaterThan(0)
    expect(plain.truncated).toEqual(['pods'])
    expect(plain.refs.k8s_privileged_containers).toMatchObject({ cis: '5.2.2', nsa: 'podSecurity' })
    expect(plain.refs.k8s_privileged_containers.controls[0]).toEqual({ frameworkId: 'nist-800-53-r5', framework: expect.any(String), ids: ['AC-6', 'CM-7'] })
    expect(checkRefs()).toBe(checkRefs())
  })
})

describe('cluster acceptances', () => {
  it('lists, upserts and revokes by tenant, cluster and check', async () => {
    const row = { checkId: 'k8s_rbac_wildcards', justification: 'j', acceptedBy: 'a', acceptedAt: new Date(), expiresAt: null }
    db.findMany.mockResolvedValue([{ ...row, id: 'x' }])
    expect(await listClusterAcceptances('t1', 'c1')).toEqual([row])
    expect(db.findMany.mock.calls[0][0].where).toEqual({ tenantId: 't1', clusterId: 'c1' })
    db.upsert.mockResolvedValue({ ...row, id: 'x' })
    await acceptClusterRisk('t1', 'c1', { checkId: 'k8s_rbac_wildcards', justification: 'j', expiresAt: null }, 'a')
    expect(db.upsert.mock.calls[0][0].where).toEqual({ tenantId_clusterId_checkId: { tenantId: 't1', clusterId: 'c1', checkId: 'k8s_rbac_wildcards' } })
    db.deleteMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 })
    expect(await revokeClusterRisk('t1', 'c1', 'k8s_rbac_wildcards')).toBe(true)
    expect(await revokeClusterRisk('t1', 'c1', 'k8s_rbac_wildcards')).toBe(false)
  })
})

describe('frameworkAssessments', () => {
  it('assesses the cluster against every framework, CIS Kubernetes Benchmark included, and names the checks for a report', async () => {
    const entry = await auditCluster('t1', input)
    if ('errorCode' in entry) throw new Error('no entry')
    const all = frameworkAssessments(entry, [])
    expect(all.map(a => a.frameworkId)).toContain('cis-kubernetes')
    const cis = all.find(a => a.frameworkId === 'cis-kubernetes')!
    expect(cis.controls.find(c => c.id === '5.3.2')?.status).toBe('failed')
    expect(cis.controls.find(c => c.id === '5.1.2')?.status).toBe('not_assessed')
    const one = frameworkAssessment(entry, [], 'cis-kubernetes', c => ({ name: `Name of ${c.id}` }))!
    expect(one.def.name).toBe('CIS Kubernetes Benchmark')
    expect(one.assessment.controls.find(c => c.id === '5.3.2')?.checks[0].name).toBe('Name of k8s_network_policies')
    expect(frameworkAssessment(entry, [], 'nope', c => ({ name: c.id }))).toBeNull()
  })
})

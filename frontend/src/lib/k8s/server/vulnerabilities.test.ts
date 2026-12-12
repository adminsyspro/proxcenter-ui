import { describe, it, expect, vi, beforeEach } from 'vitest'
import lab from '../vulnerabilities/__fixtures__/lab-k3s.json'

const custom = { listClusterCustomObject: vi.fn(), getNamespacedCustomObject: vi.fn() }
const apps = { listReplicaSetForAllNamespaces: vi.fn(), readNamespacedReplicaSet: vi.fn() }
const apis = { getAPIVersions: vi.fn() }
let buildOk = true
function clientFor(cls: { name: string }) {
  if (/Apis/.test(cls.name)) return apis
  return /AppsV1/.test(cls.name) ? apps : custom
}
vi.mock('./client', () => ({
  buildKubeClient: () => (buildOk ? { ok: true, makeApiClient: clientFor } : { ok: false }),
}))

import { listVulnerabilities, getVulnerabilityReport, clearVulnerabilityCache, DECODE_PER_CALL } from './vulnerabilities'
import { clearDiscoveryCache } from './discovery'

const input: any = { clusterId: 'c1', credentialVersion: 1, server: 'https://k:6443', cred: { type: 'token', value: 't' } }
const apiError = (code: number) => Object.assign(new Error('x'), { code })
const reports: any[] = lab.items
const meta = (r: any, rv = '1') => ({ metadata: { ...r.metadata, resourceVersion: rv } })
const RS = { metadata: { namespace: 'pxc-shop', name: 'proxy-7988fb7cb', ownerReferences: [{ kind: 'Deployment', name: 'proxy', controller: true }] } }

beforeEach(() => {
  buildOk = true
  clearVulnerabilityCache()
  clearDiscoveryCache()
  for (const fn of [...Object.values(custom), ...Object.values(apps), apis.getAPIVersions]) fn.mockReset()
  apis.getAPIVersions.mockResolvedValue({ groups: [{ name: 'aquasecurity.github.io', preferredVersion: { version: 'v1alpha1' } }] })
  custom.listClusterCustomObject.mockResolvedValue({ items: reports.map(r => meta(r)), metadata: {} })
  custom.getNamespacedCustomObject.mockImplementation(async ({ name }: any) => {
    const hit = reports.find(r => r.metadata.name === name)
    if (!hit) throw apiError(404)
    return structuredClone(hit)
  })
  apps.listReplicaSetForAllNamespaces.mockResolvedValue({ items: [RS] })
  apps.readNamespacedReplicaSet.mockResolvedValue(RS)
})

describe('listVulnerabilities', () => {
  it('lists metadata only, reads each report once, and names Deployments', async () => {
    const r = await listVulnerabilities(input)
    expect(r.value!.rows.map(x => [x.workloadKind, x.workloadName, x.critical])).toEqual([['Deployment', 'proxy', 3], ['ReplicaSet', 'broken-766cdfdfbb', 0]])
    const [args, options] = custom.listClusterCustomObject.mock.calls[0]
    expect(args).toMatchObject({ group: 'aquasecurity.github.io', version: 'v1alpha1', plural: 'vulnerabilityreports' })
    expect(options).toBeDefined()
    expect(custom.getNamespacedCustomObject).toHaveBeenCalledTimes(2)
    await listVulnerabilities(input)
    expect(custom.getNamespacedCustomObject).toHaveBeenCalledTimes(2)
    // A rescan bumps the resourceVersion: that report is read again.
    custom.listClusterCustomObject.mockResolvedValue({ items: [meta(reports[0], '2'), meta(reports[1])], metadata: { continue: 'x' } })
    const again = await listVulnerabilities(input)
    expect(custom.getNamespacedCustomObject).toHaveBeenCalledTimes(3)
    expect(again.value!.truncated).toBe(true)
  })
  it('reads at most the per-call budget, the rest pending, and keeps a report it cannot read pending', async () => {
    const many = Array.from({ length: DECODE_PER_CALL + 5 }, (_, i) => meta({ metadata: { ...reports[1].metadata, name: `r-${i}` } }))
    custom.listClusterCustomObject.mockResolvedValue({ items: many, metadata: {} })
    custom.getNamespacedCustomObject.mockImplementation(async ({ name }: any) => {
      if (name === 'r-0') throw apiError(500)
      return { ...structuredClone(reports[1]), metadata: { ...reports[1].metadata, name } }
    })
    const r = await listVulnerabilities(input)
    expect(custom.getNamespacedCustomObject).toHaveBeenCalledTimes(DECODE_PER_CALL)
    expect(r.value!.rows.filter(x => x.pending)).toHaveLength(6)
  })
  it('keeps ReplicaSet names when the ReplicaSets cannot be read, and skips that list when no row needs it', async () => {
    apps.listReplicaSetForAllNamespaces.mockRejectedValue(apiError(403))
    const r = await listVulnerabilities(input)
    expect(r.value!.rows[0].workloadKind).toBe('ReplicaSet')
    clearVulnerabilityCache()
    apps.listReplicaSetForAllNamespaces.mockClear()
    custom.listClusterCustomObject.mockResolvedValue({ items: [], metadata: {} })
    await listVulnerabilities(input)
    expect(apps.listReplicaSetForAllNamespaces).not.toHaveBeenCalled()
  })
  it('is 404 without Trivy Operator, and answers cluster failures', async () => {
    apis.getAPIVersions.mockResolvedValue({ groups: [] })
    expect(await listVulnerabilities(input)).toEqual({ ok: false, errorCode: 'not_found' })
    clearDiscoveryCache()
    apis.getAPIVersions.mockResolvedValue({ groups: [{ name: 'aquasecurity.github.io', versions: [{ version: 'v1alpha1' }] }] })
    custom.listClusterCustomObject.mockRejectedValue(apiError(403))
    expect(await listVulnerabilities(input)).toEqual({ ok: false, errorCode: 'forbidden' })
    buildOk = false
    expect(await listVulnerabilities(input)).toEqual({ ok: false, errorCode: 'config' })
  })
})

describe('getVulnerabilityReport', () => {
  it('reads one report in full, its ReplicaSet named by its Deployment', async () => {
    const r = await getVulnerabilityReport(input, 'pxc-shop', 'replicaset-proxy-7988fb7cb-proxy')
    expect(r.value).toMatchObject({ workloadKind: 'Deployment', workloadName: 'proxy', replicaSet: 'proxy-7988fb7cb' })
    expect(r.value!.vulnerabilities).toHaveLength(15)
    apps.readNamespacedReplicaSet.mockRejectedValue(apiError(404))
    expect((await getVulnerabilityReport(input, 'pxc-shop', 'replicaset-proxy-7988fb7cb-proxy')).value!.workloadKind).toBe('ReplicaSet')
  })
  it('passes a missing report, a report without identity and no Trivy on', async () => {
    expect(await getVulnerabilityReport(input, 'x', 'nope')).toEqual({ ok: false, errorCode: 'not_found' })
    custom.getNamespacedCustomObject.mockResolvedValueOnce({ metadata: {} })
    expect(await getVulnerabilityReport(input, 'x', 'y')).toEqual({ ok: false, errorCode: 'not_found' })
    custom.getNamespacedCustomObject.mockResolvedValueOnce({ ...structuredClone(reports[0]), metadata: { ...reports[0].metadata, labels: { ...reports[0].metadata.labels, 'trivy-operator.resource.kind': 'Pod' } } })
    expect((await getVulnerabilityReport(input, 'pxc-shop', 'p')).value!.workloadKind).toBe('Pod')
    apis.getAPIVersions.mockResolvedValue({ groups: [] })
    clearDiscoveryCache()
    expect(await getVulnerabilityReport(input, 'x', 'y')).toEqual({ ok: false, errorCode: 'not_found' })
    buildOk = false
    expect(await getVulnerabilityReport(input, 'x', 'y')).toEqual({ ok: false, errorCode: 'config' })
  })
})

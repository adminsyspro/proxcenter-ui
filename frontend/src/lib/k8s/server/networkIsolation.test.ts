import { describe, it, expect, vi, beforeEach } from 'vitest'

const net = {
  createNamespacedNetworkPolicy: vi.fn(), readNamespacedNetworkPolicy: vi.fn(), replaceNamespacedNetworkPolicy: vi.fn(), deleteNamespacedNetworkPolicy: vi.fn(),
  listNetworkPolicyForAllNamespaces: vi.fn(), listNamespacedNetworkPolicy: vi.fn(),
}
const core = { listNamespace: vi.fn(), readNamespace: vi.fn() }
const custom = { listClusterCustomObject: vi.fn(), listNamespacedCustomObject: vi.fn() }
const workloads = vi.fn()
const versions = vi.fn()
const clearPolicies = vi.fn()
const clearTraffic = vi.fn()
let buildOk = true
vi.mock('./client', () => ({
  buildKubeClient: () => (buildOk ? { ok: true, makeApiClient: (k: any) => ({ ObjectCoreV1Api: core, ObjectCustomObjectsApi: custom, CoreV1Api: core, CustomObjectsApi: custom } as any)[k.name] ?? net } : { ok: false }),
}))
vi.mock('./traffic', () => ({ clearTrafficCache: () => clearTraffic() }))
vi.mock('./discovery', () => ({ groupVersions: (...a: any[]) => versions(...a) }))
vi.mock('./networkPolicies', () => ({ getWorkloads: (...a: any[]) => workloads(...a), clearPolicyCache: () => clearPolicies(), POLICY_LIST_CAP: 3 }))
const projectNs = vi.fn()
vi.mock('../projects/repository', () => ({ projectNamespaceNames: (...a: any[]) => projectNs(...a) }))

import { readClusterNetwork, readSystemSources, removePresetPolicy, syncProjectNetwork, writePresetPolicy } from './networkIsolation'

const input: any = { clusterId: 'c1', credentialVersion: 1 }
const err = (code: number) => Object.assign(new Error(String(code)), { code })
const ours = (name: string, namespace: string) => ({ metadata: { name, namespace, uid: 'u', resourceVersion: '7', labels: { 'app.kubernetes.io/managed-by': 'proxcenter' } } })
const theirs = (name: string, namespace: string) => ({ metadata: { name, namespace, uid: 'u', resourceVersion: '7' } })
const TRAEFIK = new Map<string, { labels: string[]; selector: Record<string, string> | null }>([['kube-system/traefik', { labels: ['k8s:app.kubernetes.io/name=traefik'], selector: { app: 'traefik' } }]])

beforeEach(() => {
  buildOk = true
  for (const f of [...Object.values(net), ...Object.values(core), ...Object.values(custom), workloads, versions, clearPolicies, clearTraffic]) f.mockReset()
  workloads.mockResolvedValue(TRAEFIK)
  versions.mockResolvedValue(new Map())
  projectNs.mockReset().mockResolvedValue(new Set())
})

describe('writing and removing the network rules', () => {
  it('creates a rule, or replaces the one ProxCenter wrote, never another\'s; the traffic view reads again', async () => {
    const policy = { metadata: { name: 'proxcenter-deny-all', namespace: 'a1' }, spec: { ingress: [{ from: [{ podSelector: {} }] }] } }
    net.createNamespacedNetworkPolicy.mockResolvedValueOnce({})
    expect(await writePresetPolicy(input, policy)).toEqual({ ok: true, replaced: false })
    expect(net.createNamespacedNetworkPolicy.mock.calls[0][0].body.spec.ingress[0]).toEqual({ _from: [{ podSelector: {} }] })
    expect(clearPolicies).toHaveBeenCalled()
    expect(clearTraffic).toHaveBeenCalled()

    net.createNamespacedNetworkPolicy.mockRejectedValue(err(409))
    net.readNamespacedNetworkPolicy.mockResolvedValueOnce(ours('proxcenter-deny-all', 'a1'))
    net.replaceNamespacedNetworkPolicy.mockResolvedValueOnce({})
    expect(await writePresetPolicy(input, policy)).toEqual({ ok: true, replaced: true })
    expect(net.replaceNamespacedNetworkPolicy.mock.calls[0][0].body.metadata.resourceVersion).toBe('7')

    net.readNamespacedNetworkPolicy.mockResolvedValueOnce(theirs('proxcenter-deny-all', 'a1'))
    expect(await writePresetPolicy(input, policy)).toEqual({ ok: false, errorCode: 'foreign_policy' })
    net.readNamespacedNetworkPolicy.mockRejectedValueOnce(err(403))
    expect(await writePresetPolicy(input, policy)).toEqual({ ok: false, errorCode: 'forbidden' })
    net.createNamespacedNetworkPolicy.mockRejectedValueOnce(err(403))
    expect(await writePresetPolicy(input, policy)).toEqual({ ok: false, errorCode: 'forbidden' })
    buildOk = false
    expect(await writePresetPolicy(input, policy)).toEqual({ ok: false, errorCode: 'config' })
  })

  it('removes only the very rule ProxCenter wrote; a missing one is not_found', async () => {
    net.readNamespacedNetworkPolicy.mockResolvedValueOnce(ours('proxcenter-deny-all', 'a1'))
    net.deleteNamespacedNetworkPolicy.mockResolvedValueOnce({})
    expect(await removePresetPolicy(input, 'a1', 'proxcenter-deny-all')).toEqual({ ok: true })
    expect(net.deleteNamespacedNetworkPolicy.mock.calls[0][0].body).toEqual({ preconditions: { uid: 'u', resourceVersion: '7' } })
    net.readNamespacedNetworkPolicy.mockResolvedValueOnce(theirs('x', 'a1'))
    expect(await removePresetPolicy(input, 'a1', 'x')).toEqual({ ok: false, errorCode: 'foreign_policy' })
    // An object read back under another name (a path that walked elsewhere) is never deleted.
    net.readNamespacedNetworkPolicy.mockResolvedValueOnce(ours('proxcenter-quota', 'a1'))
    expect(await removePresetPolicy(input, 'a1', 'proxcenter-allow-cidr-x')).toEqual({ ok: false, errorCode: 'foreign_policy' })
    net.readNamespacedNetworkPolicy.mockRejectedValueOnce(err(404))
    expect(await removePresetPolicy(input, 'a1', 'gone')).toEqual({ ok: false, errorCode: 'not_found' })
    net.readNamespacedNetworkPolicy.mockRejectedValueOnce(err(403))
    expect(await removePresetPolicy(input, 'a1', 'x')).toEqual({ ok: false, errorCode: 'forbidden' })
    buildOk = false
    expect(await removePresetPolicy(input, 'a1', 'x')).toEqual({ ok: false, errorCode: 'config' })
  })

  it('finds the ingress controllers among the workloads, outside the projects\' namespaces', async () => {
    expect((await readSystemSources(input)).ingress).toEqual([{ namespace: 'kube-system', workload: 'traefik', selector: { app: 'traefik' } }])
    expect(projectNs).toHaveBeenCalledWith('c1')
    workloads.mockResolvedValue(new Map([...TRAEFIK, ['team-b/fake', { labels: ['k8s:app=prometheus'], selector: null }]]))
    projectNs.mockResolvedValue(new Set(['team-b']))
    expect((await readSystemSources(input)).monitoring).toEqual([])
    buildOk = false
    expect(await readSystemSources(input)).toEqual({ ingress: [], monitoring: [] })
  })
})

describe('a project\'s isolation kept in step', () => {
  const project = { name: 'shop', namespaces: ['a1', 'a2'], networkIsolation: true }

  it('writes in each namespace the policy letting in the project, kube-system and the ingress namespaces', async () => {
    net.createNamespacedNetworkPolicy.mockResolvedValue({})
    expect(await syncProjectNetwork(input, project)).toEqual({ errors: [] })
    const bodies = net.createNamespacedNetworkPolicy.mock.calls.map(c => c[0])
    expect(bodies.map(b => b.namespace).sort((a: string, b: string) => a.localeCompare(b))).toEqual(['a1', 'a2'])
    expect(bodies[0].body.spec.ingress[0]._from[0].namespaceSelector.matchExpressions[0].values).toEqual(['a1', 'a2', 'kube-system'])
    expect(bodies[0].body.metadata.labels['proxcenter.io/project']).toBe('shop')
    // Isolation only: the "same project" rules are read when the namespaces change.
    expect(net.readNamespacedNetworkPolicy).not.toHaveBeenCalled()
  })

  it('rewrites the "same project" rule ProxCenter wrote when the namespaces change, and strips a namespace leaving', async () => {
    net.createNamespacedNetworkPolicy.mockImplementation(async ({ body }: any) => { if (body.metadata.name === 'proxcenter-project-isolation') return {}; throw err(409) })
    net.readNamespacedNetworkPolicy.mockImplementation(async ({ name, namespace }: any) => {
      if (namespace === 'a2' && name === 'proxcenter-allow-same-project') throw err(404)
      if (namespace === 'gone' && name === 'proxcenter-allow-same-project') return theirs(name, namespace)
      return ours(name, namespace)
    })
    net.replaceNamespacedNetworkPolicy.mockResolvedValue({})
    net.deleteNamespacedNetworkPolicy.mockResolvedValue({})
    expect(await syncProjectNetwork(input, project, { membershipChanged: true, removed: ['gone'] })).toEqual({ errors: [] })
    const replaced = net.replaceNamespacedNetworkPolicy.mock.calls.map(c => `${c[0].namespace}/${c[0].name}`)
    expect(replaced).toEqual(['a1/proxcenter-allow-same-project'])
    expect(net.replaceNamespacedNetworkPolicy.mock.calls[0][0].body.spec.ingress[0]._from[0].namespaceSelector.matchExpressions[0].values).toEqual(['a1', 'a2'])
    // The namespace leaving loses the isolation; someone else's rule of that name stays.
    expect(net.deleteNamespacedNetworkPolicy.mock.calls.map(c => `${c[0].namespace}/${c[0].name}`)).toEqual(['gone/proxcenter-project-isolation'])
  })

  it('stops at the first namespace the cluster does not answer for: the others are reported without waiting', async () => {
    net.createNamespacedNetworkPolicy.mockRejectedValue(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
    const r = await syncProjectNetwork(input, { name: 'shop', namespaces: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'], networkIsolation: true })
    expect(r.errors).toHaveLength(6)
    expect(new Set(r.errors.map(e => e.error)).size).toBe(1)
    expect(net.createNamespacedNetworkPolicy.mock.calls.length).toBeLessThanOrEqual(4)
  })

  it('removes the isolation when switched off, and reports the namespaces the cluster refused', async () => {
    net.readNamespacedNetworkPolicy.mockImplementation(async ({ namespace, name }: any) => {
      if (namespace === 'a2') throw err(404)
      if (namespace === 'x') throw err(403)
      return ours(name, namespace)
    })
    net.deleteNamespacedNetworkPolicy.mockResolvedValue({})
    const r = await syncProjectNetwork(input, { name: 'shop', namespaces: ['a1', 'a2', 'x'], networkIsolation: false })
    expect(r.errors).toEqual([{ namespace: 'x', error: 'forbidden' }])
    expect(net.deleteNamespacedNetworkPolicy).toHaveBeenCalledTimes(1)
    expect(net.createNamespacedNetworkPolicy).not.toHaveBeenCalled()
  })

  it('reports a foreign isolation policy, a refused "same project" rewrite, and a cluster it cannot reach', async () => {
    net.createNamespacedNetworkPolicy.mockRejectedValue(err(409))
    net.readNamespacedNetworkPolicy.mockImplementation(async ({ name, namespace }: any) => {
      if (name === 'proxcenter-project-isolation' && namespace === 'a1') return theirs(name, namespace)
      if (name === 'proxcenter-allow-same-project') throw err(500)
      return ours(name, namespace)
    })
    net.replaceNamespacedNetworkPolicy.mockResolvedValue({})
    const r = await syncProjectNetwork(input, project, { membershipChanged: true })
    expect(r.errors).toEqual([{ namespace: 'a1', error: 'foreign_policy' }, { namespace: 'a2', error: expect.any(String) }])
    net.readNamespacedNetworkPolicy.mockImplementation(async ({ name, namespace }: any) => ours(name, namespace))
    net.deleteNamespacedNetworkPolicy.mockRejectedValue(err(403))
    expect((await syncProjectNetwork(input, { ...project, namespaces: [] }, { removed: ['gone'] })).errors).toEqual([{ namespace: 'gone', error: 'forbidden' }])
    buildOk = false
    expect((await syncProjectNetwork(input, project)).errors).toEqual([{ namespace: 'a1', error: 'config' }, { namespace: 'a2', error: 'config' }])
  })
})

describe('reading the network', () => {
  const np = (name: string, namespace: string) => ({ metadata: { name, namespace }, spec: { podSelector: {}, policyTypes: ['Ingress'], ingress: [] } })

  it('reads the whole cluster in three lists, Cilium\'s too when served', async () => {
    versions.mockResolvedValue(new Map([['cilium.io', 'v2']]))
    core.listNamespace.mockResolvedValue({ items: [{ metadata: { name: 'b', labels: { team: 'b', bad: 1 } } }, { metadata: { name: 'a1' } }, { metadata: {} }] })
    net.listNetworkPolicyForAllNamespaces.mockResolvedValue({ items: [np('deny', 'a1')] })
    custom.listClusterCustomObject.mockImplementation(async ({ plural }: any) => ({ items: plural === 'ciliumnetworkpolicies' ? [{ metadata: { name: 'c', namespace: 'b' }, spec: { endpointSelector: {}, ingress: [{}] } }] : [] }))
    const r = await readClusterNetwork(input, null)
    if (r.ok === false) throw new Error(r.errorCode)
    expect(r.value.namespaces).toEqual([{ name: 'a1', labels: {} }, { name: 'b', labels: { team: 'b' } }])
    expect(r.value.raw.map(p => `${p.kind}:${p.item.metadata.name}`)).toEqual(['NetworkPolicy:deny', 'CiliumNetworkPolicy:c'])
    expect(r.value.isolating).toHaveLength(2)
    expect(r.value.system.ingress).toHaveLength(1)
    expect(r.value.workloads).toBe(TRAEFIK)
    expect(r.value.truncated).toBe(true)
  })

  it('reads a project member\'s namespaces one by one, and its workloads only', async () => {
    workloads.mockResolvedValue(new Map([...TRAEFIK, ['a1/web', { labels: [], selector: null }]]))
    core.readNamespace.mockImplementation(async ({ name }: any) => { if (name === 'gone') throw err(404); return { metadata: { name } } })
    net.listNamespacedNetworkPolicy.mockImplementation(async ({ namespace }: any) => ({ items: [np('deny', namespace)] }))
    const r = await readClusterNetwork(input, ['a1', 'gone'])
    if (r.ok === false) throw new Error(r.errorCode)
    expect(r.value.namespaces).toEqual([{ name: 'a1', labels: {} }])
    expect([...(r.value.workloads ?? new Map()).keys()]).toEqual(['a1/web'])
    expect(r.value.truncated).toBe(false)
    expect(net.listNetworkPolicyForAllNamespaces).not.toHaveBeenCalled()
    expect(custom.listClusterCustomObject).not.toHaveBeenCalled()
  })

  it('fails as the cluster does', async () => {
    core.readNamespace.mockRejectedValue(err(403))
    net.listNamespacedNetworkPolicy.mockResolvedValue({ items: [] })
    expect(await readClusterNetwork(input, ['a1'])).toEqual({ ok: false, errorCode: 'forbidden' })
    buildOk = false
    expect(await readClusterNetwork(input, null)).toEqual({ ok: false, errorCode: 'config' })
  })
})

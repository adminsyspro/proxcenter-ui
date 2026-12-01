import { describe, it, expect, vi, beforeEach } from 'vitest'
import { getIsolatingPolicies, getWorkloadLabels, getWorkloads, clearPolicyCache, POLICY_LIST_CAP } from './networkPolicies'
import { clearDiscoveryCache } from './discovery'

const networking = { listNetworkPolicyForAllNamespaces: vi.fn() }
const custom = { listClusterCustomObject: vi.fn() }
const apis = { getAPIVersions: vi.fn() }
const clients: any = { networking, custom, apis }
const input: any = { clusterId: 'c1', credentialVersion: 1 }

beforeEach(() => {
  clearPolicyCache()
  clearDiscoveryCache()
  networking.listNetworkPolicyForAllNamespaces.mockReset().mockResolvedValue({ items: [{ metadata: { name: 'db', namespace: 'shop' }, spec: { podSelector: {} } }] })
  apis.getAPIVersions.mockReset().mockResolvedValue({ groups: [{ name: 'cilium.io', preferredVersion: { version: 'v2' } }] })
  custom.listClusterCustomObject.mockReset().mockImplementation(async ({ plural }: { plural: string }) => (plural === 'ciliumnetworkpolicies'
    ? { items: [{ metadata: { name: 'web', namespace: 'shop' }, spec: { endpointSelector: {}, egress: [] } }] }
    : { items: [{ metadata: { name: 'all' }, spec: { endpointSelector: {}, ingress: [] } }] }))
})

describe('getIsolatingPolicies', () => {
  it('reads Kubernetes and Cilium policies once a minute', async () => {
    const p = await getIsolatingPolicies(input, clients)
    expect(p?.map(x => `${x.kind} ${x.name}`)).toEqual(['NetworkPolicy db', 'CiliumNetworkPolicy web', 'CiliumClusterwideNetworkPolicy all'])
    expect(networking.listNetworkPolicyForAllNamespaces).toHaveBeenCalledWith({ limit: POLICY_LIST_CAP })
    expect(custom.listClusterCustomObject).toHaveBeenCalledWith({ group: 'cilium.io', version: 'v2', plural: 'ciliumclusterwidenetworkpolicies', limit: POLICY_LIST_CAP })
    await getIsolatingPolicies(input, clients)
    expect(networking.listNetworkPolicyForAllNamespaces).toHaveBeenCalledTimes(1)
  })

  it('skips Cilium when the cluster does not serve it', async () => {
    apis.getAPIVersions.mockResolvedValue({ groups: [{ name: 'apps' }] })
    expect((await getIsolatingPolicies(input, clients))?.map(x => x.name)).toEqual(['db'])
    expect(custom.listClusterCustomObject).not.toHaveBeenCalled()
  })

  it('is null when a list fails', async () => {
    custom.listClusterCustomObject.mockRejectedValue(Object.assign(new Error('x'), { code: 403 }))
    expect(await getIsolatingPolicies(input, clients)).toBeNull()
  })
})

describe('getWorkloadLabels', () => {
  it('reads the pod template labels of the workloads once a minute, null when a list fails', async () => {
    const apps: any = {
      listDeploymentForAllNamespaces: vi.fn().mockResolvedValue({ items: [{ metadata: { namespace: 'b', name: 'api' }, spec: { selector: { matchLabels: { app: 'api' } }, template: { metadata: { labels: { app: 'api', tier: 'web' } } } } }] }),
      listStatefulSetForAllNamespaces: vi.fn().mockResolvedValue({ items: [{ metadata: { namespace: 'b', name: 'db' }, spec: { selector: { matchLabels: { app: 'db' }, matchExpressions: [{ key: 'x', operator: 'Exists' }] } } }] }),
      listDaemonSetForAllNamespaces: vi.fn().mockResolvedValue({ items: [{ metadata: {} }] }),
    }
    const labels = await getWorkloadLabels(input, apps)
    expect([...labels!]).toEqual([['b/api', ['k8s:app=api', 'k8s:tier=web']], ['b/db', []]])
    expect(apps.listDeploymentForAllNamespaces).toHaveBeenCalledWith({ limit: POLICY_LIST_CAP })
    // A selector with expressions is not reused to write a policy.
    expect([...(await getWorkloads(input, apps))!].map(([k, w]) => [k, w.selector])).toEqual([['b/api', { app: 'api' }], ['b/db', null]])
    await getWorkloadLabels(input, apps)
    expect(apps.listDeploymentForAllNamespaces).toHaveBeenCalledTimes(1)
    clearPolicyCache()
    apps.listDaemonSetForAllNamespaces.mockRejectedValue(new Error('x'))
    expect(await getWorkloadLabels(input, apps)).toBeNull()
  })
})

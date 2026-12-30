import { describe, expect, it } from 'vitest'
import { isolatingPolicies } from '../traffic/policies'
import { isolationPolicy } from './isolation'
import { buildNetworkView } from './view'

const iso = (ns: string, sources: string[]) => isolationPolicy(ns, 'shop', sources)
const foreign = { metadata: { name: 'team-policy', namespace: 'a1' }, spec: { podSelector: {}, policyTypes: ['Ingress', 'Egress'], ingress: [{}], egress: [{}] } }
const preset = { metadata: { name: 'proxcenter-deny-all', namespace: 'b', labels: { 'app.kubernetes.io/managed-by': 'proxcenter' } }, spec: { podSelector: {}, policyTypes: ['Ingress'], ingress: [] } }
const suggestion = { metadata: { name: 'pxc-web-ingress', namespace: 'b', labels: { 'app.kubernetes.io/managed-by': 'proxcenter' } }, spec: { podSelector: { matchLabels: { app: 'web' } }, ingress: [{}] } }
const cilium = { metadata: { name: 'cnp', namespace: 'b' }, spec: { endpointSelector: {}, egress: [{}] } }

function view(raw: { kind: any; item: any }[], o: Record<string, any> = {}) {
  const networkPolicies = raw.filter(r => r.kind === 'NetworkPolicy').map(r => r.item)
  return buildNetworkView({
    namespaces: [{ name: 'a1', labels: {} }, { name: 'a2', labels: {} }, { name: 'b', labels: {} }, { name: 'free', labels: {} }],
    raw,
    isolating: isolatingPolicies({ networkPolicies, cilium: raw.filter(r => r.kind === 'CiliumNetworkPolicy').map(r => r.item) }),
    workloads: new Map([['a1/web', { labels: ['k8s:app=web'] }], ['b/web', { labels: ['k8s:app=web'] }], ['b/db', { labels: ['k8s:app=db'] }]]),
    system: { ingress: [{ namespace: 'kube-system', workload: 'traefik', selector: {} }], monitoring: [] },
    projects: [
      { id: 'p1', name: 'shop', networkIsolation: true, namespaces: ['a1', 'a2'] },
      { id: 'p2', name: 'team-b', networkIsolation: false, namespaces: ['b'] },
    ],
    editable: (n: string) => n !== 'a2',
    reapply: (id: string) => id === 'p1',
    guardedByKyverno: false,
    truncated: false,
    scope: 'cluster',
    ...o,
  })
}

describe('network view', () => {
  it('gives each namespace its state, project, isolation drift, applications and policies with their origin', () => {
    const v = view([
      { kind: 'NetworkPolicy', item: iso('a1', ['a1', 'a2', 'kube-system']) },
      { kind: 'NetworkPolicy', item: iso('a2', ['a1', 'kube-system']) },
      { kind: 'NetworkPolicy', item: foreign },
      { kind: 'NetworkPolicy', item: preset },
      { kind: 'NetworkPolicy', item: suggestion },
      { kind: 'CiliumNetworkPolicy', item: cilium },
    ])
    const [a1, a2, b, free] = v.namespaces
    expect(a1).toMatchObject({ name: 'a1', state: 'isolated', project: { id: 'p1', name: 'shop', isolation: true }, isolation: 'ok', apps: { total: 1, protected: 1 } })
    expect(a1.policies).toEqual([
      { name: 'proxcenter-project-isolation', kind: 'NetworkPolicy', origin: 'isolation', ingress: true, egress: false, removable: false },
      { name: 'team-policy', kind: 'NetworkPolicy', origin: 'external', ingress: true, egress: true, removable: false },
    ])
    // Its project now holds a1 too: a2's policy no longer lists the project.
    expect(a2.isolation).toBe('changed')
    expect(b).toMatchObject({ isolation: null, project: { isolation: false }, apps: { total: 2, protected: 2 } })
    expect(b.policies.map(p => [p.name, p.origin, p.removable])).toEqual([
      ['cnp', 'cilium', false], ['proxcenter-deny-all', 'proxcenter', true], ['pxc-web-ingress', 'proxcenter', false],
    ])
    expect(free).toMatchObject({ project: null, state: 'open', isolation: null, apps: { total: 0, protected: 0 }, policies: [] })
    expect(v.editable).toEqual(['a1', 'b', 'free'])
    expect(v.reapply).toEqual(['p1'])
    expect(v.system).toEqual({ namespaces: ['kube-system'], ingress: [{ namespace: 'kube-system', workload: 'traefik' }] })
  })

  it('tells a project member the system namespaces, never the names of the workloads outside its projects', () => {
    expect(view([], { scope: 'projects' }).system).toEqual({ namespaces: ['kube-system'], ingress: [{ namespace: 'kube-system' }] })
  })

  it('says the isolation is missing where its policy is gone, and keeps only the policies of the namespaces shown', () => {
    const v = view([{ kind: 'NetworkPolicy', item: { ...preset, metadata: { ...preset.metadata, namespace: 'hidden' } } }], { workloads: null })
    expect(v.namespaces[0].isolation).toBe('missing')
    expect(v.namespaces[0].apps).toBeNull()
    expect(v.isolating).toEqual([])
  })

  it('gives a project member only the clusterwide policies that select one of its namespaces', () => {
    const ccnp = (name: string, ns?: string) => ({ metadata: { name }, spec: { endpointSelector: ns ? { matchLabels: { 'io.kubernetes.pod.namespace': ns } } : {}, ingress: [{}] } })
    const input = (scope: 'cluster' | 'projects') => ({
      scope,
      namespaces: [{ name: 'a1', labels: {} }],
      isolating: isolatingPolicies({ ciliumClusterwide: [ccnp('everywhere'), ccnp('on-a1', 'a1'), ccnp('elsewhere', 'other')] }),
    })
    const names = (scope: 'cluster' | 'projects') => view([], input(scope)).isolating.map(p => p.name).sort((a, b) => a.localeCompare(b))
    expect(names('projects')).toEqual(['everywhere', 'on-a1'])
    expect(names('cluster')).toEqual(['elsewhere', 'everywhere', 'on-a1'])
  })
})

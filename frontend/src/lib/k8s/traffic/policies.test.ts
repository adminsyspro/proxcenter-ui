import { describe, expect, it } from 'vitest'
import { bareKey, isolatingPolicies, isolationOf, labelMap, matches, parseSelector, policyName } from './policies'

const np = (name: string, namespace: string, spec: any) => ({ metadata: { name, namespace }, spec })
const cnp = (name: string, namespace: string | null, spec: any, specs?: any[]) => ({ metadata: { name, ...(namespace ? { namespace } : {}) }, spec, ...(specs ? { specs } : {}) })

describe('network policies', () => {
  it('reads labels as Cilium reports them, source prefixes dropped', () => {
    expect(bareKey('k8s:app')).toBe('app')
    expect(bareKey('any:app')).toBe('app')
    expect(bareKey('app')).toBe('app')
    expect([...labelMap(['k8s:app=cart', 'k8s:io.kubernetes.pod.namespace=shop', 'reserved:host'])]).toEqual([['app', 'cart'], ['io.kubernetes.pod.namespace', 'shop'], ['host', '']])
  })

  it('evaluates label selectors, expressions included', () => {
    const labels = labelMap(['k8s:app=cart', 'k8s:tier=db'])
    expect(matches(parseSelector({})!, labels)).toBe(true)
    expect(matches(parseSelector(undefined)!, labels)).toBe(true)
    expect(matches(parseSelector({ matchLabels: { 'k8s:app': 'cart' } })!, labels)).toBe(true)
    expect(matches(parseSelector({ matchLabels: { app: 'web' } })!, labels)).toBe(false)
    const sel = (operator: string, values?: string[]) => parseSelector({ matchExpressions: [{ key: 'tier', operator, values }] })!
    expect(matches(sel('In', ['db', 'cache']), labels)).toBe(true)
    expect(matches(sel('NotIn', ['db']), labels)).toBe(false)
    expect(matches(sel('Exists'), labels)).toBe(true)
    expect(matches(sel('DoesNotExist'), labels)).toBe(false)
    expect(parseSelector({ matchExpressions: [{ key: 'x', operator: 'Gt' }] })).toBeNull()
    expect(parseSelector({ matchLabels: { a: 1 } })).toBeNull()
    expect(parseSelector('x')).toBeNull()
  })

  it('reads which directions each policy isolates', () => {
    const policies = isolatingPolicies({
      networkPolicies: [
        np('default', 'shop', { podSelector: {} }),
        np('out', 'shop', { podSelector: { matchLabels: { app: 'web' } }, egress: [{}] }),
        np('both', 'shop', { podSelector: { matchLabels: { app: 'db' } }, policyTypes: ['Ingress', 'Egress'] }),
        np('broken', 'shop', { podSelector: { matchExpressions: [{ key: 'a', operator: '??' }] } }),
        { metadata: {} },
      ],
      cilium: [
        cnp('web-egress', 'shop', { endpointSelector: { matchLabels: { 'k8s:app': 'web' } }, egress: [] }),
        cnp('multi', 'shop', undefined, [{ endpointSelector: { matchLabels: { app: 'db' } }, ingressDeny: [{}] }, { nodeSelector: {}, ingress: [] }]),
        cnp('nothing', 'shop', { endpointSelector: {} }),
        cnp('no-ns', null, { endpointSelector: {}, ingress: [] }),
      ],
      ciliumClusterwide: [cnp('lockdown', null, { endpointSelector: { matchLabels: { 'k8s:io.kubernetes.pod.namespace': 'prod' } }, ingress: [] })],
    })
    expect(policies.map(p => [p.kind, policyName(p), p.ingress, p.egress])).toEqual([
      ['NetworkPolicy', 'shop/default', true, false],
      ['NetworkPolicy', 'shop/out', true, true],
      ['NetworkPolicy', 'shop/both', true, true],
      ['CiliumNetworkPolicy', 'shop/web-egress', false, true],
      ['CiliumNetworkPolicy', 'shop/multi', true, false],
      ['CiliumClusterwideNetworkPolicy', 'lockdown', true, false],
    ])
    expect(isolatingPolicies({})).toEqual([])
  })

  it('tells which policies isolate a pod, by namespace and labels', () => {
    const policies = isolatingPolicies({
      networkPolicies: [np('db-in', 'shop', { podSelector: { matchLabels: { app: 'db' } } })],
      cilium: [cnp('web-out', 'shop', { endpointSelector: { matchLabels: { app: 'web' } }, egress: [] })],
      ciliumClusterwide: [cnp('prod-in', null, { endpointSelector: { matchLabels: { 'k8s:io.kubernetes.pod.namespace': 'prod' } }, ingress: [] })],
    })
    expect(isolationOf('shop', labelMap(['k8s:app=db']), policies)).toEqual({ ingress: ['shop/db-in'], egress: [] })
    expect(isolationOf('shop', labelMap(['k8s:app=web']), policies)).toEqual({ ingress: [], egress: ['shop/web-out'] })
    expect(isolationOf('other', labelMap(['k8s:app=db']), policies)).toEqual({ ingress: [], egress: [] })
    expect(isolationOf('prod', labelMap([]), policies)).toEqual({ ingress: ['prod-in'], egress: [] })
  })

  it('tells the NetworkPolicies ProxCenter wrote from the others', () => {
    const ours = { metadata: { name: 'pxc-db-ingress', namespace: 'shop', labels: { 'app.kubernetes.io/managed-by': 'proxcenter' } }, spec: { podSelector: { matchLabels: { app: 'db' } } } }
    const helm = { metadata: { name: 'db-helm', namespace: 'shop', labels: { 'app.kubernetes.io/managed-by': 'Helm' } }, spec: { podSelector: {} } }
    const policies = isolatingPolicies({ networkPolicies: [ours, helm] })
    expect(policies.map(p => p.managed)).toEqual([true, undefined])
    expect(isolationOf('shop', labelMap(['k8s:app=db']), policies)).toEqual({ ingress: ['shop/db-helm', 'shop/pxc-db-ingress'], egress: [], managed: ['shop/pxc-db-ingress'] })
    expect(isolationOf('shop', labelMap(['k8s:app=web']), policies)).toEqual({ ingress: ['shop/db-helm'], egress: [] })
  })
})

describe('ingress rules of a NetworkPolicy', () => {
  const np = (ingress: unknown, extra: Record<string, unknown> = {}) => isolatingPolicies({ networkPolicies: [{ metadata: { name: 'p', namespace: 'shop' }, spec: { podSelector: {}, policyTypes: ['Ingress'], ingress, ...extra } }] })[0]

  it('reads the peers, under `from` or the client\'s `_from`, and whether ports narrow a rule', () => {
    expect(np([{ from: [{ namespaceSelector: { matchLabels: { team: 'a' } }, podSelector: { matchLabels: { app: 'web' } } }], ports: [{ port: 80 }] }]).ingressRules).toEqual([
      { from: [{ namespaces: { matchLabels: { team: 'a' }, matchExpressions: [] }, pods: { matchLabels: { app: 'web' }, matchExpressions: [] } }], ports: true },
    ])
    expect(np([{ _from: [{ podSelector: {} }] }]).ingressRules).toEqual([{ from: [{ namespaces: null, pods: { matchLabels: {}, matchExpressions: [] } }], ports: false }])
    expect(np([{ from: [{ ipBlock: { cidr: '10.0.0.0/8' } }] }]).ingressRules).toEqual([{ from: [{ namespaces: null, pods: null, cidr: '10.0.0.0/8' }], ports: false }])
  })

  it('reads a rule without peers as open to all, no rule as nothing let in', () => {
    expect(np([{}]).ingressRules).toEqual([{ from: null, ports: false }])
    expect(np([{ from: [] }]).ingressRules).toEqual([{ from: null, ports: false }])
    expect(np(undefined).ingressRules).toEqual([])
  })

  it('leaves the rules out when one is malformed, and for an egress-only policy', () => {
    expect(np('x').ingressRules).toBeUndefined()
    expect(np([{ from: 'x' }]).ingressRules).toBeUndefined()
    expect(np([{ from: [null] }]).ingressRules).toBeUndefined()
    expect(np([{ from: [{ ipBlock: {} }] }]).ingressRules).toBeUndefined()
    expect(np([{ from: [{ namespaceSelector: 'x' }] }]).ingressRules).toBeUndefined()
    expect(np([{ from: [{ podSelector: 'x' }] }]).ingressRules).toBeUndefined()
    expect(np([], { policyTypes: ['Egress'], egress: [{}] }).ingressRules).toBeUndefined()
  })
})

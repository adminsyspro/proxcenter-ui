import { describe, expect, it } from 'vitest'
import { ISOLATION_POLICY_NAME, isolationDrift, isolationPolicy, isolationSources } from './isolation'

const SOURCES = isolationSources(['team-b', 'team-a'], ['kube-system', 'team-a'])

/** The policy as the client library reads it back: peers under `_from`. */
function asRead(p: Record<string, any>) {
  return { ...p, spec: { ...p.spec, ingress: p.spec.ingress.map(({ from, ...r }: any) => ({ ...r, _from: from })) } }
}

describe('project isolation policy', () => {
  it('lists the project and the system namespaces once each, sorted', () => {
    expect(SOURCES).toEqual(['kube-system', 'team-a', 'team-b'])
  })

  it('isolates every pod on ingress only, letting in the namespaces by their immutable name label', () => {
    const p = isolationPolicy('team-a', 'shop', SOURCES)
    expect(p.metadata).toEqual({
      name: ISOLATION_POLICY_NAME, namespace: 'team-a',
      labels: { 'app.kubernetes.io/managed-by': 'proxcenter', 'proxcenter.io/project': 'shop' },
    })
    expect(p.spec).toEqual({
      podSelector: {}, policyTypes: ['Ingress'],
      ingress: [{ from: [{ namespaceSelector: { matchExpressions: [{ key: 'kubernetes.io/metadata.name', operator: 'In', values: SOURCES }] } }] }],
    })
    expect(p.spec.egress).toBeUndefined()
  })
})

describe('isolation drift', () => {
  const written = isolationPolicy('team-a', 'shop', SOURCES)

  it('is ok for the policy as written, read back by the API or the client, in any order', () => {
    expect(isolationDrift(written, SOURCES)).toBe('ok')
    expect(isolationDrift(asRead(written), [...SOURCES].reverse())).toBe('ok')
  })

  it('is missing without a policy, foreign for one ProxCenter did not label', () => {
    expect(isolationDrift(null, SOURCES)).toBe('missing')
    expect(isolationDrift({ ...written, metadata: { ...written.metadata, labels: {} } }, SOURCES)).toBe('foreign')
  })

  it('is changed when the sources, the pods, the directions, the ports or the peers differ', () => {
    const change = (spec: Record<string, any>) => isolationDrift({ ...written, spec: { ...written.spec, ...spec } }, SOURCES)
    expect(isolationDrift(written, ['kube-system', 'team-a'])).toBe('changed')
    expect(change({ podSelector: { matchLabels: { app: 'x' } } })).toBe('changed')
    expect(change({ policyTypes: ['Ingress', 'Egress'] })).toBe('changed')
    expect(change({ egress: [{}] })).toBe('changed')
    expect(change({ ingress: [] })).toBe('changed')
    expect(change({ ingress: [{ ...written.spec.ingress[0], ports: [{ port: 80 }] }] })).toBe('changed')
    expect(change({ ingress: [{ from: [{ podSelector: {} }] }] })).toBe('changed')
    expect(change({ ingress: [{ from: [{ namespaceSelector: { matchLabels: { team: 'a' } } }] }] })).toBe('changed')
    expect(change({ ingress: [{ from: [{ ...written.spec.ingress[0].from[0], podSelector: { matchLabels: { app: 'x' } } }] }] })).toBe('changed')
    expect(change({ ingress: [{ from: [{ ipBlock: { cidr: '0.0.0.0/0' } }] }] })).toBe('changed')
    expect(change({ ingress: [{ from: [{ namespaceSelector: { matchExpressions: [{ key: 'kubernetes.io/metadata.name', operator: 'NotIn', values: SOURCES }] } }] }] })).toBe('changed')
    expect(change({ podSelector: 'x' })).toBe('changed')
  })

  it('reads an empty pod selector however the API spells it', () => {
    expect(isolationDrift({ ...written, spec: { ...written.spec, podSelector: { matchLabels: {}, matchExpressions: [] } } }, SOURCES)).toBe('ok')
    expect(isolationDrift({ ...written, spec: { ...written.spec, podSelector: undefined } }, SOURCES)).toBe('ok')
  })
})

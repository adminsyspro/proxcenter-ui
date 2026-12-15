import { describe, expect, it } from 'vitest'
import { countsByRule, groupViolations, violationsOf, violationsOfResource } from './reports'

const report = (ns: string, kind: string, name: string, results: any[]) => ({ metadata: { namespace: ns, name: 'uid' }, scope: { apiVersion: 'v1', kind, name, namespace: ns }, results })
const r = (policy: string, result: string, message = 'no') => ({ policy, result, message, timestamp: { seconds: 1797300000 } })

describe('violations', () => {
  const reports = [
    report('team-a', 'Deployment', 'web', [r('pxc-disallow-latest', 'fail', 'latest'), r('pxc-require-resources', 'pass'), r('pxc-pod-security', 'fail')]),
    report('team-a', 'Pod', 'web-1', [r('pxc-disallow-latest', 'fail')]),
    report('team-b', 'Pod', 'db-0', [r('external-policy', 'warn'), r('pxc-disallow-latest', 'skip')]),
    { metadata: { name: 'x' }, results: [{ policy: 'cluster-policy', result: 'error', message: 'boom', resources: [{ apiVersion: 'v1', kind: 'Namespace', name: 'team-c' }] }] },
    { metadata: { name: 'empty' } },
  ]

  it('keeps what did not pass, one row per resource and policy, ProxCenter\'s rule named', () => {
    const v = violationsOf(reports)
    expect(v.map(x => `${x.policy}:${x.kind}/${x.name}:${x.result}`)).toEqual([
      'cluster-policy:Namespace/team-c:error', 'external-policy:Pod/db-0:warn',
      'pxc-disallow-latest:Deployment/web:fail', 'pxc-disallow-latest:Pod/web-1:fail', 'pxc-pod-security:Deployment/web:fail',
    ])
    expect(v.find(x => x.name === 'web')).toMatchObject({ rule: 'disallow-latest', namespace: 'team-a', message: 'latest', at: new Date(1797300000 * 1000).toISOString() })
    expect(v.find(x => x.policy === 'external-policy')!.rule).toBeNull()
  })

  it('groups by policy or namespace, counting resources, most first', () => {
    const v = violationsOf(reports)
    expect(groupViolations(v, 'policy')).toEqual([
      { key: 'pxc-disallow-latest', count: 2, resources: 2 },
      { key: 'cluster-policy', count: 1, resources: 1 },
      { key: 'external-policy', count: 1, resources: 1 },
      { key: 'pxc-pod-security', count: 1, resources: 1 },
    ])
    expect(groupViolations(v, 'namespace')[0]).toEqual({ key: 'team-a', count: 3, resources: 2 })
  })

  it('counts the resources in violation of each of ProxCenter\'s rules, and lists one resource\'s results', () => {
    const v = violationsOf(reports)
    expect(countsByRule(v)).toEqual({ 'disallow-latest': 2, 'pod-security': 1 })
    expect(violationsOfResource(v, { namespace: 'team-a', kind: 'Deployment', name: 'web' }).map(x => x.policy)).toEqual(['pxc-disallow-latest', 'pxc-pod-security'])
  })
})

import { describe, expect, it } from 'vitest'
import { buildDetailBase } from './detail'

const meta = (o: Record<string, unknown> = {}) => ({ name: 'x', namespace: 'ci', uid: 'u1', creationTimestamp: '2026-12-01T00:00:00Z', ...o })

describe('drawer of the access and policy kinds', () => {
  it('lists the rules of a role, the core group written core', () => {
    const d = buildDetailBase('role', { metadata: meta(), rules: [{ apiGroups: [''], resources: ['pods'], verbs: ['get', 'list'] }, { apiGroups: ['apps'], resources: ['deployments'], resourceNames: ['web'], verbs: ['*'] }] })
    const rules = d.sections?.find(s => s.title === 'rules')
    expect(rules?.table?.columns).toEqual(['apiGroups', 'resources', 'resourceNames', 'verbs', 'nonResourceURLs'])
    expect(rules?.table?.rows).toEqual([['core', 'pods', '', 'get, list', ''], ['apps', 'deployments', 'web', '*', '']])
  })

  it('shows the selectors of an aggregated ClusterRole', () => {
    const d = buildDetailBase('clusterrole', { metadata: meta({ namespace: undefined }), aggregationRule: { clusterRoleSelectors: [{ matchLabels: { a: 'b' } }] }, rules: [] })
    expect(d.sections?.find(s => s.title === 'selectors')?.table?.rows).toEqual([['a=b']])
  })

  it('gives a binding its role and its subjects with their keys', () => {
    const d = buildDetailBase('rolebinding', {
      metadata: meta({ name: 'b' }),
      roleRef: { kind: 'ClusterRole', name: 'edit' },
      subjects: [{ kind: 'ServiceAccount', name: 'a' }, { kind: 'User', name: 'system:serviceaccount:ci:x' }, { kind: 'User', name: 'system:serviceaccount:bad' }],
    })
    expect(d.roleRef).toEqual({ kind: 'ClusterRole', name: 'edit' })
    expect(d.subjects?.map(s => s.key)).toEqual(['sa:ci/a', 'sa:ci/x', 'user:system:serviceaccount:bad'])
    expect(buildDetailBase('rolebinding', { metadata: meta(), roleRef: { kind: 'Role', name: 'r' } }).roleRef).toEqual({ kind: 'Role', name: 'r', namespace: 'ci' })
    expect(buildDetailBase('clusterrolebinding', { metadata: meta({ namespace: undefined }), roleRef: { kind: 'ClusterRole', name: 'view' } }).subjects).toEqual([])
  })

  it('lets a service account open its rights and lists its pull secrets', () => {
    const d = buildDetailBase('serviceaccount', { metadata: meta({ name: 'sa' }), imagePullSecrets: [{ name: 'reg' }] })
    expect(d.subjects).toEqual([{ kind: 'ServiceAccount', name: 'sa', namespace: 'ci', key: 'sa:ci/sa' }])
    expect(d.sections?.find(s => s.title === 'pullSecrets')?.table?.rows).toEqual([['reg']])
  })

  it('draws a quota as bars, most used first, without dividing by zero', () => {
    const d = buildDetailBase('resourcequota', { metadata: meta(), status: { hard: { pods: '20', 'requests.cpu': '4', 'count/jobs': '0' }, used: { pods: '20', 'requests.cpu': '1' } } })
    expect(d.sections?.find(s => s.title === 'quota')?.bars).toEqual([
      { resource: 'pods', quota: 'x', label: 'pods', used: '20', hard: '20', ratio: 1 },
      { resource: 'requests.cpu', quota: 'x', label: 'requests.cpu', used: '1', hard: '4', ratio: 0.25 },
      { resource: 'count/jobs', quota: 'x', label: 'count/jobs', used: '0', hard: '0', ratio: null },
    ])
  })

  it('reads the defaults of a LimitRange as the client stores them (_default)', () => {
    const d = buildDetailBase('limitrange', { metadata: meta(), spec: { limits: [{ type: 'Container', _default: { cpu: '500m' } }] } })
    expect(d.sections?.find(s => s.title === 'limits')?.table?.rows).toEqual([['Container', 'cpu', '500m', '', '', '', '']])
  })

  it('tables a LimitRange by type and resource', () => {
    const d = buildDetailBase('limitrange', { metadata: meta(), spec: { limits: [{ type: 'Container', default: { cpu: '500m', memory: '256Mi' }, defaultRequest: { cpu: '100m' }, max: { cpu: '2' } }, { type: 'PersistentVolumeClaim', max: { storage: '10Gi' } }] } })
    const t = d.sections?.find(s => s.title === 'limits')?.table
    expect(t?.columns).toEqual(['type', 'resource', 'default', 'defaultRequest', 'min', 'max', 'maxLimitRequestRatio'])
    expect(t?.rows).toEqual([
      ['Container', 'cpu', '500m', '100m', '', '2', ''],
      ['Container', 'memory', '256Mi', '', '', '', ''],
      ['PersistentVolumeClaim', 'storage', '', '', '', '10Gi', ''],
    ])
  })
})

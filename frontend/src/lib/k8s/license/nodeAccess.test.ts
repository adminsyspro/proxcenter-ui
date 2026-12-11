import { describe, it, expect } from 'vitest'
import { parse } from 'yaml'
import { nodeReaderRbacYaml, subjectOf, K8S_NODE_READER_ROLE } from './nodeAccess'

describe('subjectOf', () => {
  it('reads a service account from its username', () => {
    expect(subjectOf('system:serviceaccount:apps:ci-bot')).toEqual({ kind: 'ServiceAccount', name: 'ci-bot', namespace: 'apps' })
  })
  it('reads anything else as a user', () => {
    expect(subjectOf('kubernetes-admin')).toEqual({ kind: 'User', name: 'kubernetes-admin' })
    expect(subjectOf('oidc:jane@acme.com')).toEqual({ kind: 'User', name: 'oidc:jane@acme.com' })
  })
  it('is null without a username', () => {
    expect(subjectOf(undefined)).toBeNull()
    expect(subjectOf('')).toBeNull()
  })
})

describe('nodeReaderRbacYaml', () => {
  const docs = (y: string) => y.split(/^---$/m).map(d => parse(d))

  it('a read-only ClusterRole on the nodes, bound to the service account of the kubeconfig', () => {
    const [role, binding] = docs(nodeReaderRbacYaml({ kind: 'ServiceAccount', name: 'ci-bot', namespace: 'apps' }))
    expect(role).toMatchObject({ kind: 'ClusterRole', metadata: { name: K8S_NODE_READER_ROLE } })
    expect(role.rules).toEqual([{ apiGroups: [''], resources: ['nodes'], verbs: ['get', 'list'] }])
    expect(binding).toMatchObject({ kind: 'ClusterRoleBinding', roleRef: { kind: 'ClusterRole', name: K8S_NODE_READER_ROLE, apiGroup: 'rbac.authorization.k8s.io' } })
    expect(binding.subjects).toEqual([{ kind: 'ServiceAccount', name: 'ci-bot', namespace: 'apps' }])
  })
  it('bound to a user', () => {
    const [, binding] = docs(nodeReaderRbacYaml({ kind: 'User', name: 'oidc:jane@acme.com' }))
    expect(binding.subjects).toEqual([{ kind: 'User', apiGroup: 'rbac.authorization.k8s.io', name: 'oidc:jane@acme.com' }])
  })
  it('with placeholders when the identity is unknown', () => {
    const [, binding] = docs(nodeReaderRbacYaml(null))
    expect(binding.subjects).toEqual([{ kind: 'ServiceAccount', name: '<service-account>', namespace: '<namespace>' }])
  })
  it('a name that would break the YAML stays a plain value', () => {
    const [, binding] = docs(nodeReaderRbacYaml({ kind: 'User', name: 'a: b\n- kind: x' }))
    expect(binding.subjects[0].name).toBe('a: b\n- kind: x')
  })
})

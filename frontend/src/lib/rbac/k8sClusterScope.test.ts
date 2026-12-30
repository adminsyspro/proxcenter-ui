import { describe, expect, it } from 'vitest'
import { checkGrants, confineKubernetes, K8S_CLUSTER_SCOPE } from './index'
import { scopeBreadth, validateAssignmentScope } from './scope-validation'

type Grant = { scopeType: string; scopeTarget: string | null; permissions: Set<string> }
const grant = (scopeType: string, scopeTarget: string | null, ...perms: string[]): Grant => {
  const g = { scopeType, scopeTarget, permissions: new Set(perms) }
  confineKubernetes(g)
  return g
}
const grants = (...byScope: Grant[]) => ({ superAdmin: false, byScope })

describe('Kubernetes cluster scope', () => {
  it('opens its cluster, and what is inside it, to its Kubernetes rights only', () => {
    const g = grants(grant(K8S_CLUSTER_SCOPE, 'cl-a', 'k8s.view', 'k8s.manage', 'vm.view'))
    expect(checkGrants(g, 'k8s.manage', 'k8sCluster', 'cl-a')).toBe(true)
    expect(checkGrants(g, 'k8s.view', 'k8sCluster', 'cl-a:shop')).toBe(true)
    expect(checkGrants(g, 'k8s.manage', 'k8sCluster', 'cl-b')).toBe(false)
    expect(checkGrants(g, 'k8s.manage', 'k8sCluster', 'cl-ab')).toBe(false)
    // The guest right of a role scoped to a cluster is dropped.
    expect(checkGrants(g, 'vm.view')).toBe(false)
    expect(checkGrants(g, 'vm.view', 'connection', 'cl-a')).toBe(false)
  })

  it('never gives a Kubernetes right through a Proxmox scope, even resource-less', () => {
    const g = grants(grant('node', 'conn:pve1', 'k8s.manage', 'vm.view'), grant('connection', 'conn', 'k8s.view'))
    expect(checkGrants(g, 'k8s.manage')).toBe(false)
    expect(checkGrants(g, 'k8s.manage', 'global')).toBe(false)
    expect(checkGrants(g, 'k8s.view', 'k8sCluster', 'cl-a')).toBe(false)
    expect(checkGrants(g, 'vm.view', 'vm', 'conn:pve1:qemu:100')).toBe(true)
  })

  it('lets a cluster grant pass a list check, never a tenant-wide one', () => {
    const g = grants(grant(K8S_CLUSTER_SCOPE, 'cl-a', 'k8s.manage'))
    expect(checkGrants(g, 'k8s.manage', 'global')).toBe(true)
    expect(checkGrants(g, 'k8s.manage', 'k8sTenant', 'tenant')).toBe(false)
  })

  it('keeps a global grant whole: every cluster, the tenant, and the Proxmox rights', () => {
    const g = grants(grant('global', null, 'k8s.manage', 'vm.view'))
    expect(checkGrants(g, 'k8s.manage', 'k8sCluster', 'cl-z')).toBe(true)
    expect(checkGrants(g, 'k8s.manage', 'k8sTenant', 'tenant')).toBe(true)
    expect(checkGrants(g, 'vm.view', 'vm', 'conn:pve1:qemu:100')).toBe(true)
  })

  it('is an assignment scope with a target, narrower than a node', () => {
    expect(validateAssignmentScope('k8s_cluster', 'cl-a')).toEqual({ ok: true, scopeType: 'k8s_cluster', scopeTarget: 'cl-a' })
    expect(validateAssignmentScope('k8s_cluster', '').ok).toBe(false)
    expect(scopeBreadth('k8s_cluster')).toBeLessThan(scopeBreadth('node'))
  })
})

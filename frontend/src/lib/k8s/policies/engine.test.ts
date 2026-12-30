import { describe, expect, it } from 'vitest'
import { PROTECTED_NAMESPACES } from '@/lib/k8s/namespaces/spec'
import { defaultExcluded, kyvernoImages, kyvernoValues } from './engine'

describe('Kyverno install', () => {
  it('runs the admission and reports controllers only, the webhooks never seeing kube-system', () => {
    const v = kyvernoValues({ replicas: 3, excluded: ['velero'] }) as any
    expect(v.admissionController).toEqual({ replicas: 3 })
    expect(v.backgroundController).toEqual({ enabled: false })
    expect(v.cleanupController).toEqual({ enabled: false })
    expect(v.reportsController).toEqual({ enabled: true, rbac: { clusterRole: { extraResources: [{ apiGroups: [''], resources: ['pods/ephemeralcontainers'] }] } } })
    expect(v.config.webhooks.namespaceSelector.matchExpressions).toEqual([{ key: 'kubernetes.io/metadata.name', operator: 'NotIn', values: ['kube-system', 'velero'] }])
    expect(v.global).toBeUndefined()
    // Never write on Kyverno's policies and reports through Kubernetes' admin role, which a project owner holds.
    expect(v.rbac).toEqual({ roles: { aggregate: { admin: false, view: true } } })
  })

  it('takes every image from the mirror when one is given', () => {
    expect((kyvernoValues({ replicas: 1, excluded: [], mirror: 'harbor.lab/kv' }) as any).global).toEqual({ image: { registry: 'harbor.lab/kv' } })
    expect(kyvernoImages()).toEqual([
      'reg.kyverno.io/kyverno/kyverno:v1.20.0', 'reg.kyverno.io/kyverno/kyvernopre:v1.20.0', 'reg.kyverno.io/kyverno/reports-controller:v1.20.0',
      'reg.kyverno.io/kyverno/kyverno-cli:v1.20.0', 'ghcr.io/kyverno/readiness-checker:v1.20.0',
    ])
    expect(kyvernoImages('harbor.lab/kv')).toEqual([
      'harbor.lab/kv/kyverno/kyverno:v1.20.0', 'harbor.lab/kv/kyverno/kyvernopre:v1.20.0', 'harbor.lab/kv/kyverno/reports-controller:v1.20.0',
      'harbor.lab/kv/kyverno/kyverno-cli:v1.20.0', 'harbor.lab/kv/kyverno/readiness-checker:v1.20.0',
    ])
  })

  it('leaves out Kubernetes\' and ProxCenter\'s namespaces by default, never default (rule 5 watches it)', () => {
    const ex = defaultExcluded(PROTECTED_NAMESPACES)
    expect(ex).toEqual(expect.arrayContaining(['kube-system', 'kyverno', 'kube-public', 'proxcenter-users', 'velero', 'csi-proxmox', 'metallb-system']))
    expect(ex).not.toContain('default')
  })
})

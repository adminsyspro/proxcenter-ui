import { describe, expect, it } from 'vitest'
import { KIND_TABLE } from './resources'
import { buildDetailBase } from './detail'
import { sanitizeToYaml } from './sanitize'
import { SECRET_LIST_FIELD_SELECTOR, hpaMetrics, secretKeys, selectorText } from './moreKinds'

const meta = (o: Record<string, unknown> = {}) => ({ name: 'x', namespace: 'shop', uid: 'u1', creationTimestamp: '2026-12-08T00:00:00Z', ...o })
const VALUE = Buffer.from('s3cret-p4ss').toString('base64')
const secret = {
  kind: 'Secret', type: 'Opaque', metadata: meta({ annotations: { 'kubectl.kubernetes.io/last-applied-configuration': `{"data":{"password":"${VALUE}"}}` } }),
  data: { password: VALUE, user: Buffer.from('admin').toString('base64') }, stringData: { token: 'plain-token' },
}

describe('Secrets in the explorer never carry a value', () => {
  it('lists type and key count only, leaving Helm release secrets out', async () => {
    const item = KIND_TABLE.secret!.project(secret)
    expect(item.summary).toMatchObject({ type: 'Opaque', keys: '2' })
    expect(JSON.stringify(item)).not.toContain(VALUE)
    let query: any
    const make = (() => ({ listSecretForAllNamespaces: async (q: any) => { query = q; return { items: [] } } })) as any
    await KIND_TABLE.secret!.fetch(make)
    expect(query.fieldSelector).toBe(SECRET_LIST_FIELD_SELECTOR)
  })

  it('details key names and sizes, and masks every value in the YAML, last applied configuration included', () => {
    expect(secretKeys(secret)).toEqual([{ key: 'password', bytes: 11 }, { key: 'user', bytes: 5 }])
    const detail = buildDetailBase('secret', secret)
    const yaml = sanitizeToYaml(secret)
    for (const out of [JSON.stringify(detail), yaml]) {
      expect(out).not.toContain(VALUE)
      expect(out).not.toContain('plain-token')
      expect(out).not.toContain('s3cret')
    }
    expect(yaml).toContain('password: "[redacted]"')
    expect(detail.sections?.find(s => s.title === 'dataKeys')?.table?.rows).toEqual([['password', '11 B'], ['user', '5 B']])
  })
})

describe('the other kinds read in one line', () => {
  it('HPA metrics, current then target', () => {
    expect(hpaMetrics({
      spec: { metrics: [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 80 } } }, { type: 'Resource', resource: { name: 'memory', target: { averageValue: '500Mi' } } }] },
      status: { currentMetrics: [{ resource: { current: { averageUtilization: 45 } } }, { resource: { current: { averageValue: '300Mi' } } }] },
    })).toBe('cpu 45%/80%, memory 300Mi/500Mi')
  })

  it('selectors, StorageClass default, PDB health, ReplicaSet owner', () => {
    expect(selectorText({ matchLabels: { app: 'web' }, matchExpressions: [{ key: 'tier', operator: 'In', values: ['a', 'b'] }] })).toBe('app=web, tier in (a,b)')
    expect(KIND_TABLE.storageclass!.project({ metadata: meta({ annotations: { 'storageclass.kubernetes.io/is-default-class': 'true' } }), provisioner: 'csi.proxmox.sinextra.dev' }).summary)
      .toMatchObject({ provisioner: 'csi.proxmox.sinextra.dev', default: 'yes', reclaimPolicy: 'Delete', allowVolumeExpansion: 'no' })
    expect(KIND_TABLE.pdb!.project({ metadata: meta(), spec: { minAvailable: 1 }, status: { currentHealthy: 2, desiredHealthy: 1, disruptionsAllowed: 1 } }).summary)
      .toMatchObject({ minAvailable: '1', healthy: '2/1', disruptionsAllowed: '1' })
    expect(KIND_TABLE.replicaset!.project({ metadata: meta({ ownerReferences: [{ kind: 'Deployment', name: 'web', controller: true }] }), spec: { replicas: 2, template: { spec: { containers: [{ image: 'nginx:1.27' }] } } }, status: { readyReplicas: 1 } }).summary)
      .toMatchObject({ ready: '1/2', owner: 'Deployment/web', images: 'nginx:1.27' })
    expect(KIND_TABLE.networkpolicy!.project({ metadata: meta(), spec: { podSelector: {}, policyTypes: ['Ingress'], ingress: [{}] } }).summary)
      .toMatchObject({ podSelector: '*', policyTypes: 'Ingress', ingressRules: '1', egressRules: '0' })
  })
})

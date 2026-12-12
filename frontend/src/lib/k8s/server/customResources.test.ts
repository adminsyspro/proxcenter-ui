import { describe, it, expect, vi, beforeEach } from 'vitest'

const api = {
  listCustomResourceDefinition: vi.fn(),
  listClusterCustomObject: vi.fn(),
  listNamespacedCustomObject: vi.fn(),
  getNamespacedCustomObject: vi.fn(),
  getClusterCustomObject: vi.fn(),
}
vi.mock('./client', () => ({ buildKubeClient: () => ({ ok: true, makeApiClient: () => api }) }))

import { clearCountCache, clearCrdCache, countCustomObjects, crdInfo, evalJsonPath, getCustomObject, listCrds, listCustomObjects, parseCustomKind } from './customResources'

const input: any = { clusterId: 'c1', credentialVersion: 1, server: 'https://k:6443', cred: { type: 'token', value: 't' } }
const certCrd = {
  metadata: { name: 'certificates.cert-manager.io' },
  spec: {
    group: 'cert-manager.io', scope: 'Namespaced', names: { kind: 'Certificate', plural: 'certificates' },
    versions: [
      { name: 'v1alpha2', served: false, storage: false },
      { name: 'v1', served: true, storage: true, additionalPrinterColumns: [
        { name: 'Ready', type: 'string', jsonPath: '.status.conditions[?(@.type=="Ready")].status' },
        { name: 'Secret', type: 'string', jsonPath: '.spec.secretName' },
        { name: 'Issuer', type: 'string', jsonPath: '.spec.issuerRef.name', priority: 1 },
        { name: 'Age', type: 'date', jsonPath: '.metadata.creationTimestamp' },
      ] },
    ],
  },
}
const cert = {
  apiVersion: 'cert-manager.io/v1', kind: 'Certificate',
  metadata: { name: 'web', namespace: 'shop', uid: 'u1', creationTimestamp: '2026-12-08T00:00:00Z' },
  spec: { secretName: 'web-tls', issuerRef: { name: 'letsencrypt' }, addresses: ['10.42.0.213-10.42.0.219', '10.42.0.230/32'] },
  status: { conditions: [{ type: 'Issuing', status: 'False' }, { type: 'Ready', status: 'True', reason: 'Ready', message: 'up to date' }] },
}

beforeEach(() => {
  clearCrdCache()
  clearCountCache()
  for (const fn of Object.values(api)) fn.mockReset()
  api.listCustomResourceDefinition.mockResolvedValue({ items: [certCrd, { metadata: { name: 'broken' }, spec: {} }] })
})

describe('evalJsonPath', () => {
  it.each([
    ['.spec.secretName', 'web-tls'],
    ['.status.conditions[?(@.type=="Ready")].status', 'True'],
    ['.status.conditions[0].type', 'Issuing'],
    ['.status.conditions[-1].reason', 'Ready'],
    ['.status.conditions[*].type', 'Issuing,Ready'],
    ['{.spec.issuerRef.name}', 'letsencrypt'],
    ['.spec.missing.deeper', ''],
    ['.spec.addresses', '10.42.0.213-10.42.0.219, 10.42.0.230/32'],
  ])('%s gives %s', (path, value) => {
    expect(evalJsonPath(cert, path)).toBe(value)
  })
})

describe('custom resources', () => {
  it('reads a CRD: storage version, scope, its columns without Age nor low-priority ones', () => {
    expect(crdInfo(certCrd)).toEqual({
      name: 'certificates.cert-manager.io', group: 'cert-manager.io', version: 'v1', kind: 'Certificate', plural: 'certificates', scope: 'namespaced',
      columns: [
        { name: 'Ready', type: 'string', jsonPath: '.status.conditions[?(@.type=="Ready")].status' },
        { name: 'Secret', type: 'string', jsonPath: '.spec.secretName' },
      ],
    })
    expect(parseCustomKind('cr:cert-manager.io/v1/certificates')).toEqual({ group: 'cert-manager.io', version: 'v1', plural: 'certificates' })
    expect(parseCustomKind('pod')).toBeNull()
  })

  it('lists the CRDs once a minute at most, skipping a definition it cannot read', async () => {
    const a = await listCrds(input)
    await listCrds(input)
    expect(a.value?.crds.map(c => c.name)).toEqual(['certificates.cert-manager.io'])
    expect(api.listCustomResourceDefinition).toHaveBeenCalledTimes(1)
  })

  it('lists the objects of a kind with the CRD\'s columns, in a namespace or all', async () => {
    api.listNamespacedCustomObject.mockResolvedValue({ items: [cert] })
    const r = await listCustomObjects(input, 'cr:cert-manager.io/v1/certificates', 'shop')
    expect(api.listNamespacedCustomObject).toHaveBeenCalledWith(expect.objectContaining({ group: 'cert-manager.io', version: 'v1', plural: 'certificates', namespace: 'shop' }))
    expect(r.value?.items[0]).toMatchObject({ kind: 'cr:cert-manager.io/v1/certificates', name: 'web', namespace: 'shop', summary: { col0: 'True', col1: 'web-tls' } })
    api.listClusterCustomObject.mockResolvedValue({ items: [] })
    await listCustomObjects(input, 'cr:cert-manager.io/v1/certificates')
    expect(api.listClusterCustomObject).toHaveBeenCalled()
    expect((await listCustomObjects(input, 'cr:nope.io/v1/things')).errorCode).toBe('not_found')
  })

  it('details one object: kind, version, columns, conditions and its YAML', async () => {
    api.getNamespacedCustomObject.mockResolvedValue(cert)
    const r = await getCustomObject(input, 'cr:cert-manager.io/v1/certificates', 'shop', 'web')
    const d = r.value!
    expect(d.sections?.[0].rows?.map(x => [x.label, x.value])).toEqual([['Kind', 'Certificate'], ['API version', 'cert-manager.io/v1'], ['Ready', 'True'], ['Secret', 'web-tls']])
    expect(d.sections?.find(s => s.title === 'conditions')?.table?.rows).toEqual([['Issuing', 'False', '', ''], ['Ready', 'True', 'Ready', 'up to date']])
    expect(d.yaml).toContain('secretName: web-tls')
  })

  it('masks the secrets a custom object carries, in its spec and in the values YAML it embeds', async () => {
    api.getNamespacedCustomObject.mockResolvedValue({
      ...cert,
      spec: {
        secretName: 'web-tls',
        valuesContent: 'auth:\n  password: PT-CR-CANARI-password\n  token: PT-CR-CANARI-token\nreplicas: 2\n',
        set: { 'global.adminPassword': 'PT-CR-SET', 'image.tag': 'v1' },
        credentials: { apiKey: 'PT-CR-APIKEY' },
      },
    })
    const yaml = (await getCustomObject(input, 'cr:cert-manager.io/v1/certificates', 'shop', 'web')).value!.yaml
    for (const canary of ['PT-CR-CANARI-password', 'PT-CR-CANARI-token', 'PT-CR-SET', 'PT-CR-APIKEY']) expect(yaml, canary).not.toContain(canary)
    expect(yaml).toContain('[redacted:')
    // What says nothing secret stays readable.
    expect(yaml).toContain('secretName: web-tls')
    expect(yaml).toContain('replicas: 2')
    expect(yaml).toContain('image.tag: v1')
  })

  it('reads only the kinds a CRD of the cluster defines: a crafted kind never becomes another API path', async () => {
    api.getClusterCustomObject.mockResolvedValue({ kind: 'SecretList', items: [{ metadata: { name: 's' }, data: { password: 'aHVudGVyMg==' } }] })
    api.getNamespacedCustomObject.mockResolvedValue({ kind: 'SecretList', items: [] })
    for (const kind of ['cr:../api/v1', 'cr:./api/v1', 'cr:..a/v1/secrets', 'cr:a../v1/secrets', 'cr:a..b/v1/secrets', 'cr:-a.io/v1/secrets', 'cr:cert-manager.io/v1/..', 'cr:cert-manager.io/v1/.']) {
      expect(parseCustomKind(kind), kind).toBeNull()
      expect((await getCustomObject(input, kind, undefined, 'secrets')).ok, kind).toBe(false)
    }
    // A well-formed kind no CRD defines is not read either (as its list already is not).
    expect((await getCustomObject(input, 'cr:nope.io/v1/things', undefined, 'x')).errorCode).toBe('not_found')
    // Nor an object or a namespace whose name would move in the path.
    for (const [ns, name] of [['..', 'secrets'], ['shop', '..'], ['shop', '.'], ['shop/../kube-system', 'web'], ['shop', 'a/b']] as const) {
      expect((await getCustomObject(input, 'cr:cert-manager.io/v1/certificates', ns, name)).ok, `${ns}/${name}`).toBe(false)
    }
    expect(api.getClusterCustomObject).not.toHaveBeenCalled()
    expect(api.getNamespacedCustomObject).not.toHaveBeenCalled()
    expect(parseCustomKind('cr:cert-manager.io/v1/certificates')).toEqual({ group: 'cert-manager.io', version: 'v1', plural: 'certificates' })
    expect(parseCustomKind('cr:metrics.k8s.io/v1beta1/nodes')).toEqual({ group: 'metrics.k8s.io', version: 'v1beta1', plural: 'nodes' })
  })

  it('counts each kind from one list of one object, the rest from remainingItemCount, null when unread', async () => {
    const crds = [crdInfo(certCrd)!, { ...crdInfo(certCrd)!, name: 'issuers.cert-manager.io', plural: 'issuers', scope: 'cluster' as const }, { ...crdInfo(certCrd)!, name: 'orders.acme.cert-manager.io', plural: 'orders' }]
    api.listNamespacedCustomObject.mockImplementation(async (q: any) => {
      if (q.plural === 'orders') throw Object.assign(new Error('x'), { code: 403 })
      return { items: [cert], metadata: { continue: 'more', remainingItemCount: 41 } }
    })
    api.listClusterCustomObject.mockResolvedValue({ items: [] })
    const counts = await countCustomObjects(input, crds, 'shop')
    expect(counts).toEqual({ 'certificates.cert-manager.io': 42, 'issuers.cert-manager.io': 0, 'orders.acme.cert-manager.io': null })
    expect(api.listNamespacedCustomObject).toHaveBeenCalledWith(expect.objectContaining({ plural: 'certificates', namespace: 'shop', limit: 1 }))
    await countCustomObjects(input, crds, 'shop')
    expect(api.listNamespacedCustomObject).toHaveBeenCalledTimes(2)
  })
})

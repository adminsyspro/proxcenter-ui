import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  listCluster: vi.fn(), listNs: vi.fn(), patch: vi.fn(), del: vi.fn(), review: vi.fn(),
  listVwc: vi.fn(), listMwc: vi.fn(), delVwc: vi.fn(), delMwc: vi.fn(), listCrd: vi.fn(), delCrd: vi.fn(), built: { ok: true },
}))
vi.mock('@/lib/k8s/server/client', () => ({
  buildKubeClient: () => (m.built.ok ? {
    ok: true,
    makeApiClient: () => ({
      listClusterCustomObject: (...a: unknown[]) => m.listCluster(...a), listNamespacedCustomObject: (...a: unknown[]) => m.listNs(...a),
      patchClusterCustomObject: (...a: unknown[]) => m.patch(...a), deleteClusterCustomObject: (...a: unknown[]) => m.del(...a),
      createSelfSubjectReview: (...a: unknown[]) => m.review(...a),
      listValidatingWebhookConfiguration: (...a: unknown[]) => m.listVwc(...a), listMutatingWebhookConfiguration: (...a: unknown[]) => m.listMwc(...a),
      deleteValidatingWebhookConfiguration: (...a: unknown[]) => m.delVwc(...a), deleteMutatingWebhookConfiguration: (...a: unknown[]) => m.delMwc(...a),
      listCustomResourceDefinition: (...a: unknown[]) => m.listCrd(...a), deleteCustomResourceDefinition: (...a: unknown[]) => m.delCrd(...a),
    }),
  } : { ok: false }),
}))

import { clearReportCache, listPolicies, proxcenterIdentity, readViolations, removeKyvernoKinds, removeKyvernoWebhooks, removeOurPolicies, syncPolicies } from './cluster'

const input = { clusterId: 'c1', credentialVersion: 1 } as any
const err = (code: number) => Object.assign(new Error(String(code)), { code })
const ours = (rule: string, ready = true) => ({ metadata: { name: `pxc-${rule}`, labels: { 'app.kubernetes.io/managed-by': 'proxcenter', 'proxcenter.io/policy-rule': rule } }, spec: { validationActions: ['Audit'] }, status: { conditionStatus: { ready } } })

beforeEach(() => {
  m.built.ok = true
  for (const f of Object.values(m)) if (typeof f === 'function') (f as any).mockReset()
  m.patch.mockResolvedValue({})
  m.del.mockResolvedValue({})
  clearReportCache()
})

describe('policies in the cluster', () => {
  it('sets ProxCenter\'s apart from the others, with their state', async () => {
    m.listCluster.mockResolvedValue({ items: [
      ours('disallow-latest'),
      { ...ours('pod-security', false), status: { conditionStatus: { ready: false, conditions: [{ status: 'False', message: 'compile error' }] } } },
      { metadata: { name: 'zz-team', labels: {} }, spec: { validationActions: ['Deny'] }, status: { conditions: [{ status: 'True' }] } },
      { metadata: { name: 'pxc-disallow-latest-copy', labels: { 'app.kubernetes.io/managed-by': 'proxcenter', 'proxcenter.io/policy-rule': 'disallow-latest' } } },
    ], metadata: {} })
    const r = await listPolicies(input)
    expect(r.ok && r.value.ours['disallow-latest']).toEqual({ name: 'pxc-disallow-latest', ready: true, actions: ['Audit'] })
    expect(r.ok && r.value.ours['pod-security']).toMatchObject({ ready: false, message: 'compile error' })
    expect(r.ok && r.value.external.map(p => p.name)).toEqual(['pxc-disallow-latest-copy', 'zz-team'])
    expect(m.listCluster.mock.calls[0][0]).toMatchObject({ group: 'policies.kyverno.io', version: 'v1', plural: 'validatingpolicies' })
  })

  it('answers the API error', async () => {
    m.listCluster.mockRejectedValue(err(404))
    expect(await listPolicies(input)).toEqual({ ok: false, errorCode: 'not_found' })
    m.built.ok = false
    expect(await listPolicies(input)).toEqual({ ok: false, errorCode: 'config' })
  })

  it('applies the wanted policies server-side and removes only ProxCenter\'s of the rules turned off', async () => {
    m.listCluster.mockResolvedValue({ items: [ours('disallow-latest'), ours('pod-security'), { metadata: { name: 'theirs' } }] })
    const policy = { metadata: { name: 'pxc-disallow-latest' } }
    const r = await syncPolicies(input, [{ id: 'disallow-latest', policy }])
    expect(r).toEqual({ ok: true, value: { applied: ['disallow-latest'], removed: ['pod-security'] } })
    expect(m.patch.mock.calls[0][0]).toMatchObject({ name: 'pxc-disallow-latest', body: policy, fieldManager: 'proxcenter', force: true })
    expect(m.del).toHaveBeenCalledTimes(1)
    expect(m.del.mock.calls[0][0]).toMatchObject({ name: 'pxc-pod-security' })
  })

  it('takes a policy already gone as removed, and fails on any other refusal', async () => {
    m.listCluster.mockResolvedValue({ items: [ours('pod-security')] })
    m.del.mockRejectedValue(err(404))
    expect((await syncPolicies(input, [])).ok).toBe(true)
    m.patch.mockRejectedValue(err(403))
    expect(await syncPolicies(input, [{ id: 'disallow-latest', policy: { metadata: { name: 'pxc-disallow-latest' } } }])).toEqual({ ok: false, errorCode: 'forbidden' })
  })

  it('removes every policy of ProxCenter before Kyverno goes, nothing to do when its kinds are gone', async () => {
    m.listCluster.mockResolvedValue({ items: [ours('disallow-latest')] })
    expect(await removeOurPolicies(input)).toEqual({ ok: true, value: ['disallow-latest'] })
    m.listCluster.mockRejectedValue(err(404))
    expect(await removeOurPolicies(input)).toEqual({ ok: true, value: [] })
    m.listCluster.mockRejectedValue(err(500))
    expect((await removeOurPolicies(input)).ok).toBe(false)
  })
})

describe('identity', () => {
  it('reads the user of ProxCenter\'s credential, null when it cannot', async () => {
    m.review.mockResolvedValue({ status: { userInfo: { username: 'system:admin' } } })
    expect(await proxcenterIdentity(input)).toBe('system:admin')
    m.review.mockRejectedValue(err(403))
    expect(await proxcenterIdentity(input)).toBeNull()
    m.review.mockResolvedValue({ status: {} })
    expect(await proxcenterIdentity(input)).toBeNull()
    m.built.ok = false
    expect(await proxcenterIdentity(input)).toBeNull()
  })
})

describe('webhooks left behind', () => {
  it('removes Kyverno\'s webhook configurations and names those it could not', async () => {
    m.listVwc.mockResolvedValue({ items: [{ metadata: { name: 'kyverno-resource-validating-webhook-cfg' } }, { metadata: { name: 'kyverno-policy-validating-webhook-cfg' } }] })
    m.listMwc.mockRejectedValue(err(500))
    m.delVwc.mockResolvedValueOnce({}).mockRejectedValueOnce(err(403))
    expect(await removeKyvernoWebhooks(input)).toEqual(['validatingwebhookconfigurations/kyverno-policy-validating-webhook-cfg', 'mutatingwebhookconfigurations'])
    expect(m.listVwc.mock.calls[0][0]).toMatchObject({ labelSelector: 'webhook.kyverno.io/managed-by=kyverno' })
  })

  it('takes one already gone as removed', async () => {
    m.listVwc.mockResolvedValue({ items: [{ metadata: { name: 'a' } }] })
    m.listMwc.mockResolvedValue({ items: [] })
    m.delVwc.mockRejectedValue(err(404))
    expect(await removeKyvernoWebhooks(input)).toEqual([])
    m.built.ok = false
    expect(await removeKyvernoWebhooks(input)).toEqual(['unreachable'])
  })
})

describe('kinds the chart keeps', () => {
  const crd = (name: string, group: string, plural: string) => ({ metadata: { name }, spec: { group, names: { plural }, versions: [{ name: 'v1', served: true }] } })

  it('removes the empty ones, leaves and names those holding objects, never another group', async () => {
    m.listCrd.mockResolvedValue({ items: [
      crd('clusterpolicies.kyverno.io', 'kyverno.io', 'clusterpolicies'),
      crd('policies.kyverno.io', 'kyverno.io', 'policies'),
      crd('certificates.cert-manager.io', 'cert-manager.io', 'certificates'),
    ] })
    m.listCluster.mockImplementation(async ({ plural }: { plural: string }) => ({ items: plural === 'policies' ? [{ metadata: { name: 'mine' } }] : [] }))
    m.delCrd.mockResolvedValue({})
    expect(await removeKyvernoKinds(input)).toEqual(['customresourcedefinitions/policies.kyverno.io'])
    expect(m.delCrd.mock.calls.map(c => c[0].name)).toEqual(['clusterpolicies.kyverno.io'])
    expect(m.listCrd.mock.calls[0][0]).toMatchObject({ labelSelector: 'app.kubernetes.io/instance=kyverno' })
  })

  it('names what it could not remove or read', async () => {
    m.listCrd.mockResolvedValue({ items: [crd('cleanuppolicies.kyverno.io', 'kyverno.io', 'cleanuppolicies')] })
    m.listCluster.mockResolvedValue({ items: [] })
    m.delCrd.mockRejectedValue(err(403))
    expect(await removeKyvernoKinds(input)).toEqual(['customresourcedefinitions/cleanuppolicies.kyverno.io'])
    m.delCrd.mockRejectedValue(err(404))
    expect(await removeKyvernoKinds(input)).toEqual([])
    m.listCrd.mockRejectedValue(err(500))
    expect(await removeKyvernoKinds(input)).toEqual(['customresourcedefinitions'])
    m.built.ok = false
    expect(await removeKyvernoKinds(input)).toEqual(['unreachable'])
  })
})

describe('reports', () => {
  const report = (ns: string) => ({ metadata: { namespace: ns }, scope: { kind: 'Pod', name: 'p', namespace: ns }, results: [{ policy: 'pxc-disallow-latest', result: 'fail', message: 'x' }] })

  it('reads the whole cluster once a minute for whoever sees it all', async () => {
    m.listCluster.mockResolvedValueOnce({ items: [report('a')] }).mockResolvedValueOnce({ items: [], metadata: { continue: 'more' } })
    const r = await readViolations(input, { all: true }, 1000)
    expect(r.ok && r.value).toMatchObject({ truncated: true, violations: [{ namespace: 'a', rule: 'disallow-latest' }] })
    expect(m.listCluster.mock.calls.map(c => c[0].plural)).toEqual(['policyreports', 'clusterpolicyreports'])
    expect(m.listCluster.mock.calls[0][0]).toMatchObject({ group: 'wgpolicyk8s.io', version: 'v1alpha2', limit: 2000 })
    await readViolations(input, { all: true }, 30_000)
    expect(m.listCluster).toHaveBeenCalledTimes(2)
    m.listCluster.mockResolvedValue({ items: [] })
    await readViolations(input, { all: true }, 70_000)
    expect(m.listCluster).toHaveBeenCalledTimes(4)
  })

  it('reads a project member\'s namespaces one by one, never the cluster-wide lists', async () => {
    m.listNs.mockImplementation(async ({ namespace }: { namespace: string }) => ({ items: [report(namespace), report('elsewhere')] }))
    const r = await readViolations(input, { all: false, namespaces: new Set(['b', 'a']) } as any)
    expect(m.listCluster).not.toHaveBeenCalled()
    expect(m.listNs.mock.calls.map(c => c[0].namespace)).toEqual(['a', 'b'])
    expect(r.ok && r.value.violations.map(v => v.namespace)).toEqual(['a', 'b'])
  })

  it('shows nothing while the report kinds are not served, and fails on any other error', async () => {
    m.listCluster.mockRejectedValue(err(404))
    expect((await readViolations(input, { all: true })).value?.violations).toEqual([])
    clearReportCache('c1')
    m.listCluster.mockRejectedValue(err(401))
    expect(await readViolations(input, { all: true })).toEqual({ ok: false, errorCode: 'auth_failed' })
  })
})

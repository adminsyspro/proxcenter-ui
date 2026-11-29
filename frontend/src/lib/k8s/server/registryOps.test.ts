import { describe, it, expect, vi, beforeEach } from 'vitest'

const api = {
  listDeploymentForAllNamespaces: vi.fn(),
  listStatefulSetForAllNamespaces: vi.fn(),
  listDaemonSetForAllNamespaces: vi.fn(),
  listCronJobForAllNamespaces: vi.fn(),
  listJobForAllNamespaces: vi.fn(),
  readNamespacedSecret: vi.fn(),
  createNamespacedSecret: vi.fn(),
  replaceNamespacedSecret: vi.fn(),
  readNamespacedServiceAccount: vi.fn(),
  patchNamespacedServiceAccount: vi.fn(),
}
let buildOk = true
vi.mock('./client', () => ({
  buildKubeClient: () => (buildOk ? { ok: true, makeApiClient: () => api } : { ok: false }),
}))

import { listWorkloadImages, applyPullSecret, WORKLOAD_LIST_CAP, MANAGED_BY_LABEL } from './registryOps'

const input: any = { clusterId: 'c1', credentialVersion: 1, server: 'https://k:6443', cred: { type: 'token', value: 't' } }
const apiError = (code: number) => Object.assign(new Error('x'), { code })
const tpl = (containers: string[], init: string[] = []) => ({
  spec: { containers: containers.map((image, i) => ({ name: `c${i}`, image })), initContainers: init.map((image, i) => ({ name: `i${i}`, image })) },
})
const obj = (ns: string, name: string, extra: Record<string, unknown> = {}) => ({ metadata: { namespace: ns, name, ...extra } })

beforeEach(() => {
  buildOk = true
  for (const fn of Object.values(api)) fn.mockReset().mockResolvedValue({ items: [] })
})

describe('listWorkloadImages', () => {
  it('collects the containers and init containers of every kind, capped lists, CronJob jobs under the CronJob', async () => {
    api.listDeploymentForAllNamespaces.mockResolvedValue({ items: [{ ...obj('shop', 'web'), spec: { template: tpl(['nginx:1.27'], ['busybox']) } }] })
    api.listStatefulSetForAllNamespaces.mockResolvedValue({ items: [{ ...obj('db', 'pg'), spec: { template: tpl(['postgres:17']) } }], metadata: { _continue: 'more' } })
    api.listCronJobForAllNamespaces.mockResolvedValue({ items: [{ ...obj('ops', 'backup'), spec: { jobTemplate: { spec: { template: tpl(['harbor.lab/ops/backup:2']) } } } }] })
    api.listJobForAllNamespaces.mockResolvedValue({
      items: [
        { ...obj('ops', 'backup-123', { ownerReferences: [{ kind: 'CronJob' }] }), spec: { template: tpl(['harbor.lab/ops/backup:2']) } },
        { ...obj('ops', 'migrate'), spec: { template: tpl(['harbor.lab/ops/migrate:1']) } },
      ],
    })
    const r = await listWorkloadImages(input)
    expect(r.ok).toBe(true)
    expect(r.value!.truncated).toBe(true)
    expect(r.value!.images).toEqual([
      { kind: 'deployment', namespace: 'shop', name: 'web', container: 'i0', image: 'busybox' },
      { kind: 'deployment', namespace: 'shop', name: 'web', container: 'c0', image: 'nginx:1.27' },
      { kind: 'statefulset', namespace: 'db', name: 'pg', container: 'c0', image: 'postgres:17' },
      { kind: 'cronjob', namespace: 'ops', name: 'backup', container: 'c0', image: 'harbor.lab/ops/backup:2' },
      { kind: 'job', namespace: 'ops', name: 'migrate', container: 'c0', image: 'harbor.lab/ops/migrate:1' },
    ])
    expect(api.listDeploymentForAllNamespaces).toHaveBeenCalledWith({ limit: WORKLOAD_LIST_CAP })
  })
  it('a refused list fails the cluster with its code', async () => {
    api.listDaemonSetForAllNamespaces.mockRejectedValue(apiError(403))
    expect(await listWorkloadImages(input)).toEqual({ ok: false, errorCode: 'forbidden' })
  })
  it('config when no client can be built', async () => {
    buildOk = false
    expect(await listWorkloadImages(input)).toEqual({ ok: false, errorCode: 'config' })
  })
})

describe('applyPullSecret', () => {
  const spec = { namespace: 'shop', name: 'harbor-pull', dockerConfigJson: '{"auths":{}}', registryName: 'harbor' }

  it('creates the secret, labelled and annotated, its content base64', async () => {
    api.readNamespacedSecret.mockRejectedValue(apiError(404))
    const r = await applyPullSecret(input, spec)
    expect(r).toEqual({ ok: true, value: { created: true, serviceAccountUpdated: false } })
    const body = api.createNamespacedSecret.mock.calls[0][0].body
    expect(body.type).toBe('kubernetes.io/dockerconfigjson')
    expect(body.metadata.labels[MANAGED_BY_LABEL]).toBe('proxcenter')
    expect(body.metadata.annotations['proxcenter.io/registry']).toBe('harbor')
    expect(Buffer.from(body.data['.dockerconfigjson'], 'base64').toString()).toBe('{"auths":{}}')
  })
  it('replaces a secret ProxCenter wrote, keeping its resourceVersion', async () => {
    api.readNamespacedSecret.mockResolvedValue({ metadata: { resourceVersion: '42', labels: { [MANAGED_BY_LABEL]: 'proxcenter' } } })
    const r = await applyPullSecret(input, spec)
    expect(r.value).toEqual({ created: false, serviceAccountUpdated: false })
    expect(api.replaceNamespacedSecret.mock.calls[0][0].body.metadata.resourceVersion).toBe('42')
    expect(api.createNamespacedSecret).not.toHaveBeenCalled()
  })
  it('never touches a secret of that name ProxCenter did not write', async () => {
    api.readNamespacedSecret.mockResolvedValue({ metadata: { labels: { other: 'x' } } })
    expect(await applyPullSecret(input, spec)).toEqual({ ok: false, errorCode: 'conflict' })
    expect(api.replaceNamespacedSecret).not.toHaveBeenCalled()
  })
  it('appends the secret to the service account, creates the list when absent, leaves it when present', async () => {
    api.readNamespacedSecret.mockRejectedValue(apiError(404))
    api.readNamespacedServiceAccount.mockResolvedValue({ imagePullSecrets: [{ name: 'old' }] })
    expect((await applyPullSecret(input, { ...spec, serviceAccount: 'default' })).value).toEqual({ created: true, serviceAccountUpdated: true })
    expect(api.patchNamespacedServiceAccount.mock.calls[0][0].body).toEqual([{ op: 'add', path: '/imagePullSecrets/-', value: { name: 'harbor-pull' } }])

    api.patchNamespacedServiceAccount.mockClear()
    api.readNamespacedServiceAccount.mockResolvedValue({})
    await applyPullSecret(input, { ...spec, serviceAccount: 'default' })
    expect(api.patchNamespacedServiceAccount.mock.calls[0][0].body).toEqual([{ op: 'add', path: '/imagePullSecrets', value: [{ name: 'harbor-pull' }] }])

    api.patchNamespacedServiceAccount.mockClear()
    api.readNamespacedServiceAccount.mockResolvedValue({ imagePullSecrets: [{ name: 'harbor-pull' }] })
    expect((await applyPullSecret(input, { ...spec, serviceAccount: 'default' })).value!.serviceAccountUpdated).toBe(false)
    expect(api.patchNamespacedServiceAccount).not.toHaveBeenCalled()
  })
  it('a missing service account fails before the secret is written', async () => {
    api.readNamespacedServiceAccount.mockRejectedValue(apiError(404))
    expect(await applyPullSecret(input, { ...spec, serviceAccount: 'ci' })).toEqual({ ok: false, errorCode: 'not_found' })
    expect(api.createNamespacedSecret).not.toHaveBeenCalled()
  })
  it('a refused read is returned as such', async () => {
    api.readNamespacedSecret.mockRejectedValue(apiError(403))
    expect(await applyPullSecret(input, spec)).toEqual({ ok: false, errorCode: 'forbidden' })
  })
})

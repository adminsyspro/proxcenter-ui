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
  listSecretForAllNamespaces: vi.fn(),
  listServiceAccountForAllNamespaces: vi.fn(),
  listNamespacedServiceAccount: vi.fn(),
  deleteNamespacedSecret: vi.fn(),
}
let buildOk = true
vi.mock('./client', () => ({
  buildKubeClient: () => (buildOk ? { ok: true, makeApiClient: () => api } : { ok: false }),
}))

import { listWorkloadImages, applyPullSecret, listManagedPullSecrets, deletePullSecret, WORKLOAD_LIST_CAP, MANAGED_BY_LABEL, PULL_SECRET_LIST_CAP, REGISTRY_ID_ANNOTATION } from './registryOps'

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

describe('listManagedPullSecrets', () => {
  const b64 = (v: string) => Buffer.from(v, 'utf8').toString('base64')
  const managed = (ns: string, name: string, annotations: Record<string, string>) => ({
    metadata: { namespace: ns, name, annotations, creationTimestamp: '2026-12-07T09:00:00Z' },
    data: { '.dockerconfigjson': b64('{"auths":{}}') },
  })

  it('lists the secrets ProxCenter wrote, each with the service accounts of its namespace listing it', async () => {
    api.listSecretForAllNamespaces.mockResolvedValue({ items: [
      managed('shop', 'lab-pull', { 'proxcenter.io/registry': 'lab', [REGISTRY_ID_ANNOTATION]: 'g1' }),
      managed('ops', 'old-pull', { 'proxcenter.io/registry': 'lab' }),
    ] })
    api.listServiceAccountForAllNamespaces.mockResolvedValue({ items: [
      { metadata: { namespace: 'shop', name: 'web' }, imagePullSecrets: [{ name: 'lab-pull' }] },
      { metadata: { namespace: 'shop', name: 'default' }, imagePullSecrets: [{ name: 'other' }, { name: 'lab-pull' }] },
      { metadata: { namespace: 'ops', name: 'default' }, imagePullSecrets: [{ name: 'lab-pull' }] },
    ] })
    const r = await listManagedPullSecrets(input)
    expect(api.listSecretForAllNamespaces).toHaveBeenCalledWith({
      labelSelector: `${MANAGED_BY_LABEL}=proxcenter`, fieldSelector: 'type=kubernetes.io/dockerconfigjson', limit: PULL_SECRET_LIST_CAP,
    })
    expect(r.value!.truncated).toBe(false)
    expect(r.value!.secrets).toEqual([
      { namespace: 'shop', name: 'lab-pull', registryName: 'lab', registryId: 'g1', createdAt: '2026-12-07T09:00:00.000Z', dockerConfigJson: '{"auths":{}}', serviceAccounts: ['default', 'web'] },
      { namespace: 'ops', name: 'old-pull', registryName: 'lab', registryId: null, createdAt: '2026-12-07T09:00:00.000Z', dockerConfigJson: '{"auths":{}}', serviceAccounts: [] },
    ])
  })

  it('reads no service account when there is no secret, and says when a list stops short', async () => {
    api.listSecretForAllNamespaces.mockResolvedValue({ items: [], metadata: { _continue: 'x' } })
    expect(await listManagedPullSecrets(input)).toEqual({ ok: true, value: { secrets: [], truncated: true } })
    expect(api.listServiceAccountForAllNamespaces).not.toHaveBeenCalled()
  })

  it('a refused list fails with its code', async () => {
    api.listSecretForAllNamespaces.mockRejectedValue(apiError(403))
    expect(await listManagedPullSecrets(input)).toEqual({ ok: false, errorCode: 'forbidden' })
  })
})

describe('deletePullSecret', () => {
  it('takes the secret off the service accounts listing it, then deletes it', async () => {
    api.readNamespacedSecret.mockResolvedValue({ metadata: { labels: { [MANAGED_BY_LABEL]: 'proxcenter' } } })
    api.listNamespacedServiceAccount.mockResolvedValue({ items: [
      { metadata: { name: 'default' }, imagePullSecrets: [{ name: 'other' }, { name: 'lab-pull' }] },
      { metadata: { name: 'web' }, imagePullSecrets: [{ name: 'other' }] },
      { metadata: { name: 'api' } },
    ] })
    const r = await deletePullSecret(input, 'shop', 'lab-pull')
    expect(r).toEqual({ ok: true, value: { serviceAccounts: ['default'] } })
    expect(api.patchNamespacedServiceAccount).toHaveBeenCalledTimes(1)
    expect(api.patchNamespacedServiceAccount.mock.calls[0][0]).toEqual({
      name: 'default', namespace: 'shop',
      body: [{ op: 'test', path: '/imagePullSecrets/1/name', value: 'lab-pull' }, { op: 'remove', path: '/imagePullSecrets/1' }],
    })
    expect(api.deleteNamespacedSecret).toHaveBeenCalledWith({ name: 'lab-pull', namespace: 'shop' })
    expect(api.patchNamespacedServiceAccount.mock.invocationCallOrder[0]).toBeLessThan(api.deleteNamespacedSecret.mock.invocationCallOrder[0])
  })

  it('leaves a secret ProxCenter did not write: conflict, nothing touched', async () => {
    api.readNamespacedSecret.mockResolvedValue({ metadata: { labels: {} } })
    expect(await deletePullSecret(input, 'shop', 'lab-pull')).toEqual({ ok: false, errorCode: 'conflict' })
    expect(api.patchNamespacedServiceAccount).not.toHaveBeenCalled()
    expect(api.deleteNamespacedSecret).not.toHaveBeenCalled()
  })

  it('a secret already gone is not_found', async () => {
    api.readNamespacedSecret.mockRejectedValue(apiError(404))
    expect(await deletePullSecret(input, 'shop', 'lab-pull')).toEqual({ ok: false, errorCode: 'not_found' })
  })
})

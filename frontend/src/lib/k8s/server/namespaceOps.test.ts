import { describe, it, expect, vi, beforeEach } from 'vitest'

const api = {
  readNamespace: vi.fn(),
  createNamespace: vi.fn(),
  patchNamespace: vi.fn(),
  deleteNamespace: vi.fn(),
  listNamespacedResourceQuota: vi.fn(),
  readNamespacedResourceQuota: vi.fn(),
  createNamespacedResourceQuota: vi.fn(),
  replaceNamespacedResourceQuota: vi.fn(),
  deleteNamespacedResourceQuota: vi.fn(),
  createNamespacedLimitRange: vi.fn(),
  deleteNamespacedLimitRange: vi.fn(),
  listNamespacedPod: vi.fn(),
  listNamespacedDeployment: vi.fn(),
  listNamespacedStatefulSet: vi.fn(),
  listNamespacedDaemonSet: vi.fn(),
  listNamespacedService: vi.fn(),
  listNamespacedPersistentVolumeClaim: vi.fn(),
  listNamespacedSecret: vi.fn(),
}
let buildOk = true
vi.mock('./client', () => ({
  buildKubeClient: () => (buildOk ? { ok: true, makeApiClient: () => api } : { ok: false }),
}))

import { CONTENT_LIST_CAP, createNamespace, deleteNamespace, holdToProjectPodSecurity, readNamespaceState, settingsPatch, updateNamespace } from './namespaceOps'

const input: any = { clusterId: 'c1', credentialVersion: 1, server: 'https://k:6443', cred: { type: 'token', value: 't' } }
const apiError = (code: number) => Object.assign(new Error('x'), { code })
const names = (...n: string[]) => ({ items: n.map(name => ({ metadata: { name } })) })
const settings = (over: Record<string, unknown> = {}) => ({ labels: {}, annotations: {}, podSecurity: null, quota: null, ...over }) as any

beforeEach(() => {
  buildOk = true
  for (const fn of Object.values(api)) fn.mockReset().mockResolvedValue({ items: [] })
})

describe('readNamespaceState', () => {
  it('names Flux from a key under toolkit.fluxcd.io or one of its subdomains, never from a lookalike', async () => {
    for (const [labels, want] of [
      [{ 'kustomize.toolkit.fluxcd.io/name': 'apps' }, 'flux'],
      [{ 'toolkit.fluxcd.io/tenant': 'team-a' }, 'flux'],
      [{ 'eviltoolkit.fluxcd.io/name': 'x' }, null],
      [{ 'example.com/toolkit.fluxcd.io': 'x' }, null],
    ] as const) {
      api.readNamespace.mockResolvedValue({ metadata: { name: 'shop', labels }, status: { phase: 'Active' } })
      for (const m of ['listNamespacedResourceQuota', 'listNamespacedPod', 'listNamespacedDeployment', 'listNamespacedService', 'listNamespacedPersistentVolumeClaim', 'listNamespacedSecret'] as const) {
        api[m].mockReset().mockResolvedValue({ items: [] })
      }
      const r = await readNamespaceState(input, 'shop')
      expect(r.ok).toBe(true)
      expect(r.value?.gitops).toBe(want)
    }
  })

  it('reads labels apart from Kubernetes\' own, the level, ProxCenter\'s quota and the content from name lists', async () => {
    api.readNamespace.mockResolvedValue({
      metadata: {
        name: 'shop',
        labels: { team: 'web', 'kubernetes.io/metadata.name': 'shop', 'pod-security.kubernetes.io/enforce': 'baseline' },
        annotations: { 'example.com/owner': 'jane', 'argocd.argoproj.io/tracking-id': 'shop:/Namespace:shop' },
      },
      status: { phase: 'Active' },
    })
    api.listNamespacedResourceQuota.mockResolvedValue({ items: [
      { metadata: { name: 'proxcenter-quota' }, spec: { hard: { 'requests.cpu': '4', 'requests.memory': '8Gi', pods: '50' } } },
      { metadata: { name: 'team-limits' }, spec: { hard: { 'limits.cpu': '8' } } },
    ] })
    api.listNamespacedPod.mockImplementation(async (q: any) => (q.fieldSelector ? names('a', 'b') : { ...names('a', 'b', 'c'), metadata: { _continue: 'more' } }))
    api.listNamespacedDeployment.mockResolvedValue(names('web', 'api'))
    api.listNamespacedService.mockResolvedValue(names('web'))
    api.listNamespacedPersistentVolumeClaim.mockResolvedValue(names('data'))
    api.listNamespacedSecret.mockResolvedValue({ items: [
      { metadata: { name: 'sh.helm.release.v1.web.v1', labels: { name: 'web' } } },
      { metadata: { name: 'sh.helm.release.v1.web.v2', labels: { name: 'web' } } },
    ] })
    const r = await readNamespaceState(input, 'shop')
    expect(r.ok).toBe(true)
    expect(r.value).toEqual({
      name: 'shop', phase: 'Active',
      labels: { team: 'web' },
      annotations: { 'example.com/owner': 'jane' },
      reserved: { 'kubernetes.io/metadata.name': 'shop', 'pod-security.kubernetes.io/enforce': 'baseline', 'argocd.argoproj.io/tracking-id': 'shop:/Namespace:shop' },
      podSecurity: 'baseline',
      quota: { cpu: '4', memory: '8Gi', pods: 50 },
      otherQuotas: ['team-limits'],
      contents: { pods: 3, podsRunning: 2, deployments: 2, statefulsets: 0, daemonsets: 0, services: 1, volumes: 1, truncated: true },
      helmReleases: ['web'],
      gitops: 'argocd',
      protected: false,
    })
    expect(api.listNamespacedPod).toHaveBeenCalledWith({ namespace: 'shop', limit: CONTENT_LIST_CAP }, expect.anything())
    expect(api.listNamespacedSecret).toHaveBeenCalledWith(expect.objectContaining({ labelSelector: 'owner=helm', fieldSelector: 'type=helm.sh/release.v1' }), expect.anything())
  })

  it('leaves the content out when a count fails, and says not found for a missing namespace', async () => {
    api.readNamespace.mockResolvedValue({ metadata: { name: 'kube-system' }, status: { phase: 'Active' } })
    api.listNamespacedService.mockRejectedValue(apiError(403))
    const r = await readNamespaceState(input, 'kube-system')
    expect(r.value).toMatchObject({ contents: null, protected: true, quota: null, podSecurity: null })
    api.readNamespace.mockRejectedValue(apiError(404))
    expect(await readNamespaceState(input, 'gone')).toEqual({ ok: false, errorCode: 'not_found' })
  })
})

describe('createNamespace', () => {
  it('creates the namespace with its labels and level, then the quota and default requests', async () => {
    api.readNamespacedResourceQuota.mockRejectedValue(apiError(404))
    const r = await createNamespace(input, { name: 'shop', ...settings({ labels: { team: 'web' }, annotations: { a: 'b' }, podSecurity: 'restricted', quota: { cpu: '4', memory: null, pods: 50 } }) })
    expect(r).toEqual({ ok: true, value: { quotaError: null } })
    expect(api.createNamespace).toHaveBeenCalledWith({ body: { metadata: { name: 'shop', labels: { team: 'web', 'pod-security.kubernetes.io/enforce': 'restricted' }, annotations: { a: 'b' } } } })
    expect(api.createNamespacedResourceQuota).toHaveBeenCalledWith({ namespace: 'shop', body: expect.objectContaining({ metadata: expect.objectContaining({ name: 'proxcenter-quota', labels: { 'app.kubernetes.io/managed-by': 'proxcenter' } }), spec: { hard: { 'requests.cpu': '4', pods: '50' } } }) })
    expect(api.createNamespacedLimitRange).toHaveBeenCalledWith({ namespace: 'shop', body: expect.objectContaining({ spec: { limits: [{ type: 'Container', defaultRequest: { cpu: '100m', memory: '128Mi' } }] } }) })
  })

  it('creates no quota when none is asked, says conflict for an existing name, and keeps the namespace when the quota fails', async () => {
    expect(await createNamespace(input, { name: 'shop', ...settings() })).toEqual({ ok: true, value: { quotaError: null } })
    expect(api.createNamespacedResourceQuota).not.toHaveBeenCalled()
    api.createNamespace.mockRejectedValueOnce(apiError(409))
    expect(await createNamespace(input, { name: 'shop', ...settings() })).toEqual({ ok: false, errorCode: 'conflict' })
    api.readNamespacedResourceQuota.mockRejectedValue(apiError(404))
    api.createNamespacedResourceQuota.mockRejectedValue(apiError(403))
    expect(await createNamespace(input, { name: 'shop', ...settings({ quota: { cpu: '1', memory: null, pods: null } }) })).toEqual({ ok: true, value: { quotaError: 'forbidden' } })
  })
})

describe('updateNamespace', () => {
  it('patches only what changed, removes dropped keys, never touches Kubernetes\' keys', () => {
    const patch = settingsPatch(
      { labels: { team: 'web', old: 'x', 'kubernetes.io/metadata.name': 'shop', 'pod-security.kubernetes.io/enforce': 'baseline' }, annotations: { keep: '1' } },
      settings({ labels: { team: 'web', tier: 'front' }, annotations: { keep: '1' }, podSecurity: null }),
    )
    expect(patch).toEqual({ metadata: { labels: { old: null, tier: 'front', 'pod-security.kubernetes.io/enforce': null }, annotations: {} } })
  })

  it('sends the merge patch, replaces ProxCenter\'s quota and keeps the default requests', async () => {
    api.readNamespace.mockResolvedValue({ metadata: { name: 'shop', labels: { team: 'web' } } })
    api.readNamespacedResourceQuota.mockResolvedValue({ metadata: { name: 'proxcenter-quota', resourceVersion: '7' } })
    api.createNamespacedLimitRange.mockRejectedValue(apiError(409))
    const r = await updateNamespace(input, 'shop', settings({ labels: { team: 'api' }, podSecurity: 'baseline', quota: { cpu: null, memory: '2Gi', pods: null } }))
    expect(r).toEqual({ ok: true, value: { updated: true } })
    expect(api.patchNamespace).toHaveBeenCalledWith({ name: 'shop', body: { metadata: { labels: { team: 'api', 'pod-security.kubernetes.io/enforce': 'baseline' }, annotations: {} } } }, expect.anything())
    expect(api.replaceNamespacedResourceQuota).toHaveBeenCalledWith(expect.objectContaining({ name: 'proxcenter-quota', namespace: 'shop', body: expect.objectContaining({ metadata: expect.objectContaining({ resourceVersion: '7' }), spec: { hard: { 'requests.memory': '2Gi' } } }) }))
  })

  it('removes ProxCenter\'s quota and default requests when the quota is taken off, missing ones included', async () => {
    api.readNamespace.mockResolvedValue({ metadata: { name: 'shop' } })
    api.deleteNamespacedLimitRange.mockRejectedValue(apiError(404))
    expect(await updateNamespace(input, 'shop', settings())).toEqual({ ok: true, value: { updated: true } })
    expect(api.deleteNamespacedResourceQuota).toHaveBeenCalledWith({ name: 'proxcenter-quota', namespace: 'shop' })
    expect(api.deleteNamespacedLimitRange).toHaveBeenCalledWith({ name: 'proxcenter-defaults', namespace: 'shop' })
  })
})

describe('deleteNamespace', () => {
  it('deletes a namespace, refuses Kubernetes\' own without calling the cluster', async () => {
    expect(await deleteNamespace(input, 'shop')).toEqual({ ok: true, value: { deleted: true } })
    expect(api.deleteNamespace).toHaveBeenCalledWith({ name: 'shop' })
    api.deleteNamespace.mockClear()
    expect(await deleteNamespace(input, 'kube-system')).toEqual({ ok: false, errorCode: 'conflict' })
    expect(api.deleteNamespace).not.toHaveBeenCalled()
    buildOk = false
    expect(await deleteNamespace(input, 'shop')).toEqual({ ok: false, errorCode: 'config' })
  })
})

describe('holdToProjectPodSecurity', () => {
  it('raises a namespace without a level, or a privileged one, to baseline before it joins a project', async () => {
    for (const labels of [{}, { 'pod-security.kubernetes.io/enforce': 'privileged' }]) {
      api.readNamespace.mockResolvedValue({ metadata: { name: 'legacy', labels } })
      api.patchNamespace.mockReset().mockResolvedValue({})
      expect(await holdToProjectPodSecurity(input, 'legacy')).toEqual({ ok: true, value: { level: 'baseline', raised: true } })
      expect(api.patchNamespace).toHaveBeenCalledWith(
        { name: 'legacy', body: { metadata: { labels: { 'pod-security.kubernetes.io/enforce': 'baseline' } } } },
        expect.anything(),
      )
    }
  })

  it('keeps a baseline or restricted level as it is', async () => {
    for (const level of ['baseline', 'restricted']) {
      api.readNamespace.mockResolvedValue({ metadata: { name: 'app', labels: { 'pod-security.kubernetes.io/enforce': level } } })
      api.patchNamespace.mockReset()
      expect(await holdToProjectPodSecurity(input, 'app')).toEqual({ ok: true, value: { level, raised: false } })
      expect(api.patchNamespace).not.toHaveBeenCalled()
    }
  })

  it('reports the cluster refusing the read or the label', async () => {
    api.readNamespace.mockRejectedValue(apiError(404))
    expect(await holdToProjectPodSecurity(input, 'gone')).toEqual({ ok: false, errorCode: 'not_found' })
    api.readNamespace.mockResolvedValue({ metadata: { name: 'app', labels: {} } })
    api.patchNamespace.mockRejectedValue(apiError(403))
    expect(await holdToProjectPodSecurity(input, 'app')).toEqual({ ok: false, errorCode: 'forbidden' })
  })
})

import { describe, it, expect, vi, beforeEach } from 'vitest'
import lab from '../gitops/__fixtures__/lab-k3s.json'

const custom = {
  listClusterCustomObject: vi.fn(),
  getNamespacedCustomObject: vi.fn(),
  patchNamespacedCustomObject: vi.fn(),
}
const apis = { getAPIVersions: vi.fn() }
let buildOk = true
vi.mock('./client', () => ({
  buildKubeClient: () => (buildOk
    ? { ok: true, makeApiClient: (cls: { name: string }) => (cls.name === 'ApisApi' || cls.name === 'ObjectApisApi' ? apis : custom) }
    : { ok: false }),
}))

import { listGitOps, getGitOpsObject, runGitOpsAction, clearGitOpsCache, GITOPS_LIST_CAP } from './gitops'

const input: any = { clusterId: 'c1', credentialVersion: 1, server: 'https://k:6443', cred: { type: 'token', value: 't' } }
const apiError = (code: number) => Object.assign(new Error('x'), { code })
const PLURAL_KIND: Record<string, keyof typeof lab> = {
  applications: 'Application', applicationsets: 'ApplicationSet', appprojects: 'AppProject',
  kustomizations: 'Kustomization', helmreleases: 'HelmRelease', gitrepositories: 'GitRepository',
}
const groups = (names: string[]) => ({ groups: names.map(name => ({ name, preferredVersion: { version: name === 'argoproj.io' ? 'v1alpha1' : 'v1' } })) })
const ALL = ['argoproj.io', 'kustomize.toolkit.fluxcd.io', 'helm.toolkit.fluxcd.io', 'source.toolkit.fluxcd.io', 'apps']
const NOW = new Date('2026-11-29T20:00:00.000Z')

beforeEach(() => {
  buildOk = true
  clearGitOpsCache()
  for (const fn of [...Object.values(custom), apis.getAPIVersions]) fn.mockReset()
  apis.getAPIVersions.mockResolvedValue(groups(ALL))
  custom.listClusterCustomObject.mockImplementation(async ({ plural }: any) => ({ items: structuredClone((lab as any)[PLURAL_KIND[plural]]), metadata: {} }))
  custom.getNamespacedCustomObject.mockImplementation(async ({ plural, name }: any) => {
    const hit = (lab as any)[PLURAL_KIND[plural]].find((o: any) => o.metadata.name === name)
    if (!hit) throw apiError(404)
    return structuredClone(hit)
  })
  custom.patchNamespacedCustomObject.mockResolvedValue({})
})

describe('listGitOps', () => {
  it('discovers the groups once, lists each kind at the preferred version, capped', async () => {
    const r = await listGitOps(input)
    expect(r.ok).toBe(true)
    expect(r.value).toMatchObject({ argocd: true, flux: true, truncated: false, failed: [] })
    expect(r.value!.rows).toHaveLength(10)
    expect(custom.listClusterCustomObject).toHaveBeenCalledTimes(6)
    expect(custom.listClusterCustomObject).toHaveBeenCalledWith({ group: 'argoproj.io', version: 'v1alpha1', plural: 'applications', limit: GITOPS_LIST_CAP })
    await listGitOps(input)
    expect(apis.getAPIVersions).toHaveBeenCalledTimes(1)
  })
  it('lists nothing when neither tool is installed', async () => {
    apis.getAPIVersions.mockResolvedValue(groups(['apps']))
    const r = await listGitOps(input)
    expect(r.value).toEqual({ argocd: false, flux: false, rows: [], truncated: false, failed: [] })
    expect(custom.listClusterCustomObject).not.toHaveBeenCalled()
  })
  it('takes a 404 kind as absent (Argo Rollouts without Argo CD)', async () => {
    apis.getAPIVersions.mockResolvedValue(groups(['argoproj.io']))
    custom.listClusterCustomObject.mockRejectedValue(apiError(404))
    const r = await listGitOps(input)
    expect(r.value).toMatchObject({ argocd: false, flux: false, rows: [] })
  })
  it('reports kinds it may not read, and fails when none is readable', async () => {
    custom.listClusterCustomObject.mockImplementation(async ({ plural }: any) => {
      if (plural === 'helmreleases') throw apiError(403)
      return { items: structuredClone((lab as any)[PLURAL_KIND[plural]]), metadata: plural === 'applications' ? { continue: 'x' } : {} }
    })
    const partial = await listGitOps(input)
    expect(partial.value).toMatchObject({ truncated: true, failed: [{ kind: 'HelmRelease', errorCode: 'forbidden' }] })
    custom.listClusterCustomObject.mockRejectedValue(apiError(403))
    expect(await listGitOps(input)).toEqual({ ok: false, errorCode: 'forbidden' })
  })
  it('answers the discovery failure and a client that cannot be built', async () => {
    apis.getAPIVersions.mockRejectedValue(apiError(401))
    expect(await listGitOps(input)).toEqual({ ok: false, errorCode: 'auth_failed' })
    buildOk = false
    expect(await listGitOps(input)).toEqual({ ok: false, errorCode: 'config' })
  })
})

describe('getGitOpsObject', () => {
  it('reads one object, and the Applications of an AppProject', async () => {
    const r = await getGitOpsObject(input, 'Kustomization', 'flux-system', 'podinfo')
    expect(r.value!.row).toMatchObject({ kind: 'Kustomization', name: 'podinfo' })
    const p = await getGitOpsObject(input, 'AppProject', 'argocd', 'team-a')
    expect(p.value!.row.count).toBe(2)
  })
  it('is 404 for an unknown object or a group not served', async () => {
    expect(await getGitOpsObject(input, 'Application', 'argocd', 'nope')).toEqual({ ok: false, errorCode: 'not_found' })
    apis.getAPIVersions.mockResolvedValue(groups(['apps']))
    clearGitOpsCache()
    expect(await getGitOpsObject(input, 'Application', 'argocd', 'guestbook')).toEqual({ ok: false, errorCode: 'not_found' })
    buildOk = false
    expect(await getGitOpsObject(input, 'Application', 'argocd', 'guestbook')).toEqual({ ok: false, errorCode: 'config' })
  })
})

describe('runGitOpsAction', () => {
  it('patches an Application with a merge patch under its field manager', async () => {
    const r = await runGitOpsAction(input, 'Application', 'argocd', 'guestbook', 'suspend', NOW)
    expect(r).toEqual({ ok: true, value: {} })
    const [args, options] = custom.patchNamespacedCustomObject.mock.calls[0]
    expect(args).toMatchObject({ group: 'argoproj.io', version: 'v1alpha1', namespace: 'argocd', plural: 'applications', name: 'guestbook', fieldManager: 'proxcenter' })
    expect(args.body.spec).toEqual({ syncPolicy: { automated: null } })
    expect(options).toBeDefined()
  })
  it('refreshes a Flux source before the object, and hands back the request time', async () => {
    const r = await runGitOpsAction(input, 'Kustomization', 'flux-system', 'podinfo', 'sync', NOW)
    expect(r).toEqual({ ok: true, value: { requestedAt: NOW.toISOString() } })
    const calls = custom.patchNamespacedCustomObject.mock.calls.map(c => `${c[0].plural}/${c[0].name}`)
    expect(calls).toEqual(['gitrepositories/podinfo', 'kustomizations/podinfo'])
  })
  it('still syncs when the source cannot be refreshed', async () => {
    custom.patchNamespacedCustomObject.mockImplementationOnce(async () => { throw apiError(403) })
    const r = await runGitOpsAction(input, 'Kustomization', 'flux-system', 'podinfo', 'sync', NOW)
    expect(r.ok).toBe(true)
    expect(custom.patchNamespacedCustomObject).toHaveBeenCalledTimes(2)
  })
  it('refuses what the object does not accept, and passes conflicts and missing objects on', async () => {
    expect(await runGitOpsAction(input, 'Application', 'argocd', 'guestbook', 'resume', NOW)).toEqual({ ok: false, errorCode: 'not_allowed' })
    expect(custom.patchNamespacedCustomObject).not.toHaveBeenCalled()
    custom.patchNamespacedCustomObject.mockRejectedValue(apiError(409))
    expect(await runGitOpsAction(input, 'Application', 'argocd', 'guestbook', 'suspend', NOW)).toEqual({ ok: false, errorCode: 'conflict' })
    expect(await runGitOpsAction(input, 'Application', 'argocd', 'nope', 'sync', NOW)).toEqual({ ok: false, errorCode: 'not_found' })
    apis.getAPIVersions.mockResolvedValue(groups(['apps']))
    clearGitOpsCache()
    expect(await runGitOpsAction(input, 'GitRepository', 'flux-system', 'podinfo', 'sync', NOW)).toEqual({ ok: false, errorCode: 'not_found' })
    buildOk = false
    expect(await runGitOpsAction(input, 'GitRepository', 'flux-system', 'podinfo', 'sync', NOW)).toEqual({ ok: false, errorCode: 'config' })
  })
})

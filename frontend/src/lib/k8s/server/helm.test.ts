import { describe, it, expect, vi, beforeEach } from 'vitest'
import { gzipSync } from 'node:zlib'

const api = {
  listSecretForAllNamespaces: vi.fn(),
  listNamespacedSecret: vi.fn(),
  readNamespacedSecret: vi.fn(),
}
let buildOk = true
vi.mock('./client', () => ({
  buildKubeClient: () => (buildOk ? { ok: true, makeApiClient: () => api } : { ok: false }),
}))

import { listHelmReleases, getHelmHistory, getHelmRevision, getHelmRevisionNumbers, getHelmReleaseCurrent, getHelmReleaseManifest, clearHelmCache } from './helm'
import { DECODE_PER_CALL, MAX_RELEASE_VALUES } from '../helm/release'
import { openAnswer, resetAnswerBudget } from './answerBudget'

const input: any = { clusterId: 'c1', credentialVersion: 1, server: 'https://k:6443', cred: { type: 'token', value: 't' } }
const apiError = (code: number) => Object.assign(new Error('x'), { code })

function encode(rel: unknown): string {
  return Buffer.from(gzipSync(Buffer.from(JSON.stringify(rel))).toString('base64')).toString('base64')
}
const meta = (ns: string, name: string, version: number, status = 'superseded', rv = '1') => ({
  metadata: { name: `sh.helm.release.v1.${name}.v${version}`, namespace: ns, resourceVersion: rv, labels: { owner: 'helm', name, version: String(version), status } },
})
const release = (ns: string, name: string, version: number, extra: Record<string, unknown> = {}) => ({
  name, namespace: ns, version,
  info: { status: 'deployed', description: 'Install complete', last_deployed: '2026-11-29T10:00:00Z', notes: 'Password is hunter22' },
  chart: { metadata: { name: 'demo', version: '1.0.0', appVersion: '2.0' }, values: { replicaCount: 1, auth: { password: 'changeme' } } },
  config: { auth: { password: 'hunter22' } },
  manifest: '---\napiVersion: v1\nkind: Secret\nmetadata:\n  name: s\nstringData:\n  password: hunter22\n',
  hooks: [{ name: 'h1', kind: 'Job', events: ['post-rollback'] }],
  ...extra,
})

beforeEach(() => {
  buildOk = true
  resetAnswerBudget()
  clearHelmCache()
  for (const fn of Object.values(api)) fn.mockReset()
  api.readNamespacedSecret.mockImplementation(async ({ name, namespace }: any) => {
    const m = /^sh\.helm\.release\.v1\.(.+)\.v(\d+)$/.exec(name)!
    return { data: { release: encode(release(namespace, m[1], Number(m[2]))) } }
  })
})

describe('listHelmReleases', () => {
  it('lists metadata only, groups by release and summarises the latest revision once', async () => {
    api.listSecretForAllNamespaces.mockResolvedValue({ items: [meta('web', 'shop', 1), meta('web', 'shop', 2, 'deployed'), meta('ops', 'blog', 1, 'failed'), { metadata: { name: 'x' } }] })
    const r = await listHelmReleases(input)
    expect(r.ok).toBe(true)
    expect(r.value!.truncated).toBe(false)
    expect(r.value!.releases).toEqual([
      expect.objectContaining({ namespace: 'ops', name: 'blog', revision: 1, revisions: 1, chart: 'demo', chartVersion: '1.0.0', appVersion: '2.0' }),
      expect.objectContaining({ namespace: 'web', name: 'shop', revision: 2, revisions: 2, status: 'deployed' }),
    ])
    const [query, options] = api.listSecretForAllNamespaces.mock.calls[0]
    expect(query).toEqual({ labelSelector: 'owner=helm', fieldSelector: 'type=helm.sh/release.v1', limit: 500 })
    expect(options).toBeDefined()
    expect(api.readNamespacedSecret.mock.calls.map(c => c[0].name).sort()).toEqual(['sh.helm.release.v1.blog.v1', 'sh.helm.release.v1.shop.v2'])

    api.readNamespacedSecret.mockClear()
    await listHelmReleases(input)
    expect(api.readNamespacedSecret).not.toHaveBeenCalled()
  })
  it('reads a revision again once its resourceVersion changed', async () => {
    api.listSecretForAllNamespaces.mockResolvedValue({ items: [meta('web', 'shop', 1, 'deployed', '1')] })
    await listHelmReleases(input)
    api.listSecretForAllNamespaces.mockResolvedValue({ items: [meta('web', 'shop', 1, 'superseded', '2')] })
    await listHelmReleases(input)
    expect(api.readNamespacedSecret).toHaveBeenCalledTimes(2)
  })
  it('decodes at most the per-call budget, the rest marked pending', async () => {
    const items = Array.from({ length: DECODE_PER_CALL + 3 }, (_, i) => meta('web', `app${i}`, 1, 'deployed'))
    api.listSecretForAllNamespaces.mockResolvedValue({ items, metadata: { _continue: 'more' } })
    const r = await listHelmReleases(input)
    expect(r.value!.truncated).toBe(true)
    expect(api.readNamespacedSecret).toHaveBeenCalledTimes(DECODE_PER_CALL)
    expect(r.value!.releases.filter(x => x.pending)).toHaveLength(3)
  })
  it('keeps the metadata line of a revision that cannot be decoded', async () => {
    api.listSecretForAllNamespaces.mockResolvedValue({ items: [meta('web', 'shop', 1, 'deployed')] })
    api.readNamespacedSecret.mockResolvedValue({ data: {} })
    const r = await listHelmReleases(input)
    expect(r.value!.releases[0]).toMatchObject({ name: 'shop', status: 'deployed', pending: true })
  })
  it('fails with the cluster code, config without a client', async () => {
    api.listSecretForAllNamespaces.mockRejectedValue(apiError(403))
    expect(await listHelmReleases(input)).toEqual({ ok: false, errorCode: 'forbidden' })
    buildOk = false
    expect(await listHelmReleases(input)).toEqual({ ok: false, errorCode: 'config' })
  })
})

describe('getHelmHistory', () => {
  it('lists the revisions of the release in its namespace, newest first', async () => {
    api.listNamespacedSecret.mockResolvedValue({ items: [meta('web', 'shop', 1), meta('web', 'shop', 2, 'deployed')] })
    const r = await getHelmHistory(input, 'web', 'shop')
    expect(r.value!.revisions.map(x => x.revision)).toEqual([2, 1])
    expect(api.listNamespacedSecret.mock.calls[0][0]).toEqual({ namespace: 'web', labelSelector: 'owner=helm,name=shop', fieldSelector: 'type=helm.sh/release.v1', limit: 500 })
  })
  it('serves the Flux HelmRelease that owns the release, read from the labels of the newest secret', async () => {
    const owned = (version: number, owner?: string) => {
      const m = meta('web', 'shop', version)
      if (owner) (m.metadata.labels as any)['helm.toolkit.fluxcd.io/name'] = owner
      return m
    }
    api.listNamespacedSecret.mockResolvedValue({ items: [owned(1), owned(2, 'shop-hr')] })
    expect((await getHelmHistory(input, 'web', 'shop')).value!.fluxOwner).toBe('shop-hr')
    api.listNamespacedSecret.mockResolvedValue({ items: [owned(1)] })
    expect((await getHelmHistory(input, 'web', 'shop')).value).not.toHaveProperty('fluxOwner')
  })
  it('not_found without revisions, the cluster code on failure', async () => {
    api.listNamespacedSecret.mockResolvedValue({ items: [] })
    expect(await getHelmHistory(input, 'web', 'shop')).toEqual({ ok: false, errorCode: 'not_found' })
    api.listNamespacedSecret.mockRejectedValue(apiError(401))
    expect(await getHelmHistory(input, 'web', 'shop')).toEqual({ ok: false, errorCode: 'auth_failed' })
    buildOk = false
    expect(await getHelmHistory(input, 'web', 'shop')).toEqual({ ok: false, errorCode: 'config' })
  })
})

describe('getHelmRevisionNumbers', () => {
  it('reads the revision numbers from metadata only, never a release', async () => {
    api.listNamespacedSecret.mockResolvedValue({ items: [meta('web', 'shop', 1), meta('web', 'shop', 3), meta('web', 'other', 2)] })
    expect(await getHelmRevisionNumbers(input, 'web', 'shop')).toEqual({ ok: true, value: [3, 1] })
    expect(api.readNamespacedSecret).not.toHaveBeenCalled()
    api.listNamespacedSecret.mockRejectedValue(apiError(403))
    expect(await getHelmRevisionNumbers(input, 'web', 'shop')).toEqual({ ok: false, errorCode: 'forbidden' })
    buildOk = false
    expect(await getHelmRevisionNumbers(input, 'web', 'shop')).toEqual({ ok: false, errorCode: 'config' })
  })
})

describe('getHelmRevision', () => {
  it('serves notes, values, computed values, manifest and hooks with the secrets masked', async () => {
    const r = await getHelmRevision(input, 'web', 'shop', 2)
    expect(r.ok).toBe(true)
    const d = r.value!
    expect(d).toMatchObject({ name: 'shop', namespace: 'web', revision: 2, chart: 'demo', hooks: [{ name: 'h1', kind: 'Job', events: ['post-rollback'] }] })
    expect(JSON.stringify(d)).not.toContain('hunter22')
    expect(JSON.stringify(d)).not.toContain('changeme')
    expect(d.computedValues).toContain('replicaCount: 1')
    expect(d.notes).toMatch(/Password is \[redacted:[0-9a-f]{8}\]/)
    expect(api.readNamespacedSecret.mock.calls[0][0]).toEqual({ name: 'sh.helm.release.v1.shop.v2', namespace: 'web' })
  })
  it('empty values and manifest come back empty', async () => {
    api.readNamespacedSecret.mockResolvedValue({ data: { release: encode(release('web', 'shop', 1, { config: {}, manifest: '', hooks: undefined, chart: {} })) } })
    const d = (await getHelmRevision(input, 'web', 'shop', 1)).value!
    expect(d).toMatchObject({ values: '', computedValues: '', manifest: '', hooks: [] })
  })
  it('not_found when the secret holds another release, the cluster code otherwise', async () => {
    api.readNamespacedSecret.mockResolvedValue({ data: { release: encode(release('web', 'other', 1)) } })
    expect(await getHelmRevision(input, 'web', 'shop', 1)).toEqual({ ok: false, errorCode: 'not_found' })
    api.readNamespacedSecret.mockRejectedValue(apiError(404))
    expect(await getHelmRevision(input, 'web', 'shop', 1)).toEqual({ ok: false, errorCode: 'not_found' })
    api.readNamespacedSecret.mockResolvedValue({ data: { release: Buffer.from(Buffer.from('{not json').toString('base64')).toString('base64') } })
    expect(await getHelmRevision(input, 'web', 'shop', 1)).toEqual({ ok: false, errorCode: 'config' })
    buildOk = false
    expect(await getHelmRevision(input, 'web', 'shop', 1)).toEqual({ ok: false, errorCode: 'config' })
  })
})

describe('getHelmReleaseCurrent and getHelmReleaseManifest (server only)', () => {
  it('the user-supplied values of the newest revision, unmasked', async () => {
    api.listNamespacedSecret.mockResolvedValue({ items: [meta('web', 'shop', 1), meta('web', 'shop', 3, 'deployed'), meta('web', 'shop', 2)] })
    const r = await getHelmReleaseCurrent(input, 'web', 'shop')
    expect(r).toEqual({ ok: true, value: { config: { auth: { password: 'hunter22' } }, chartName: 'demo' } })
    expect(api.listNamespacedSecret.mock.calls[0][0]).toMatchObject({ namespace: 'web', labelSelector: 'owner=helm,name=shop' })
    expect(api.readNamespacedSecret).toHaveBeenCalledTimes(1)
    expect(api.readNamespacedSecret.mock.calls[0][0]).toEqual({ name: 'sh.helm.release.v1.shop.v3', namespace: 'web' })
  })
  it('not_found without revisions or for a secret of another release; the read failures', async () => {
    api.listNamespacedSecret.mockResolvedValue({ items: [meta('web', 'shop', 1)] })
    api.readNamespacedSecret.mockResolvedValueOnce({ data: { release: encode(release('web', 'other', 1)) } })
    expect(await getHelmReleaseCurrent(input, 'web', 'shop')).toEqual({ ok: false, errorCode: 'not_found' })
    api.listNamespacedSecret.mockResolvedValue({ items: [] })
    expect(await getHelmReleaseCurrent(input, 'web', 'shop')).toEqual({ ok: false, errorCode: 'not_found' })
    api.listNamespacedSecret.mockRejectedValueOnce(apiError(403))
    expect((await getHelmReleaseCurrent(input, 'web', 'shop')).errorCode).toBe('forbidden')
    buildOk = false
    expect(await getHelmReleaseCurrent(input, 'web', 'shop')).toEqual({ ok: false, errorCode: 'config' })
  })
  it('getHelmReleaseCurrent: the values and the chart name of the newest revision, in one read', async () => {
    api.listNamespacedSecret.mockResolvedValue({ items: [meta('web', 'shop', 1), meta('web', 'shop', 2, 'deployed')] })
    expect(await getHelmReleaseCurrent(input, 'web', 'shop')).toEqual({ ok: true, value: { config: { auth: { password: 'hunter22' } }, chartName: 'demo' } })
    expect(api.readNamespacedSecret).toHaveBeenCalledTimes(1)
    api.readNamespacedSecret.mockResolvedValueOnce({ data: { release: encode(release('web', 'shop', 2, { chart: null, config: null })) } })
    expect(await getHelmReleaseCurrent(input, 'web', 'shop')).toEqual({ ok: true, value: { config: {}, chartName: '' } })
  })
  it('the manifest of the newest revision', async () => {
    api.listNamespacedSecret.mockResolvedValue({ items: [meta('web', 'shop', 1)] })
    const r = await getHelmReleaseManifest(input, 'web', 'shop')
    expect(r.ok).toBe(true)
    expect(r.value).toContain('kind: Secret')
  })
})

describe('a release made to cost', () => {
  const heavy = { config: { a: Array.from({ length: MAX_RELEASE_VALUES }, () => ({})) } }
  const serve = (extra: Record<string, unknown>) => api.readNamespacedSecret.mockImplementation(async () => ({ data: { release: encode(release('web', 'shop', 1, extra)) } }))

  it('is refused in full, and to an upgrade', async () => {
    serve(heavy)
    api.listNamespacedSecret.mockResolvedValue({ items: [meta('web', 'shop', 1)] })
    expect(await getHelmRevision(input, 'web', 'shop', 1)).toEqual({ ok: false, errorCode: 'config' })
    expect(await getHelmReleaseCurrent(input, 'web', 'shop')).toEqual({ ok: false, errorCode: 'config' })
  })
  it('keeps its metadata line in the list, and is not read again at each refresh', async () => {
    serve(heavy)
    api.listSecretForAllNamespaces.mockResolvedValue({ items: [meta('web', 'shop', 1, 'deployed')] })
    for (let i = 0; i < 2; i++) expect((await listHelmReleases(input)).value!.releases).toEqual([expect.objectContaining({ name: 'shop', status: 'deployed', revision: 1 })])
    expect(api.readNamespacedSecret).toHaveBeenCalledTimes(1)
  })
  it('has its manifest refused when its objects hold too many values', async () => {
    serve({ manifest: '- a\n'.repeat(600_000) })
    api.listNamespacedSecret.mockResolvedValue({ items: [meta('web', 'shop', 1)] })
    expect((await getHelmRevision(input, 'web', 'shop', 1)).value!.manifest).toBeNull()
    expect(await getHelmReleaseManifest(input, 'web', 'shop')).toEqual({ ok: false, errorCode: 'config' })
  })
  it('counts with the answers of its cluster', async () => {
    const other = openAnswer('k:6443', { answer: Infinity, cluster: Infinity, all: Infinity, free: 0, settleMs: 0, heldShare: 1, holdMs: 0, deadlineMs: 0, used: () => 0 })
    other.add(Buffer.alloc(64 << 20, 0x2c))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    serve({ manifest: 'x'.repeat(1 << 20) })
    expect(await getHelmRevision(input, 'web', 'shop', 1)).toEqual({ ok: false, errorCode: 'unreachable' })
    other.drop()
    expect((await getHelmRevision(input, 'web', 'shop', 1)).ok).toBe(true)
  })
})

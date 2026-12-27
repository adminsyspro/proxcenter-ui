import { describe, it, expect } from 'vitest'
import { gzipSync } from 'node:zlib'
import {
  asStatus, decodeRelease, groupRevisions, isNamespace, isReleaseName, releaseSecretName, revisionMetaOf, summaryOf,
  MAX_RELEASE_VALUES, ReleaseTooLarge,
} from './release'

/** data.release as the API serves it: base64 of Helm's base64 of the gzipped JSON. */
function encodeRelease(rel: unknown, gzip = true): string {
  const json = Buffer.from(JSON.stringify(rel))
  const helm = (gzip ? gzipSync(json) : json).toString('base64')
  return Buffer.from(helm).toString('base64')
}

const meta = (name: string, version: string, extra: Record<string, unknown> = {}) => ({
  name: `sh.helm.release.v1.${name}.v${version}`,
  namespace: 'web',
  resourceVersion: '42',
  creationTimestamp: new Date('2026-11-29T10:00:00Z'),
  labels: { owner: 'helm', name, version, status: 'deployed' },
  ...extra,
})

describe('names', () => {
  it('accepts release names and namespaces as Helm and Kubernetes do', () => {
    expect(isReleaseName('my-app.v2')).toBe(true)
    expect(isReleaseName('App')).toBe(false)
    expect(isReleaseName('a'.repeat(54))).toBe(false)
    expect(isReleaseName(undefined)).toBe(false)
    expect(isNamespace('kube-system')).toBe(true)
    expect(isNamespace('a.b')).toBe(false)
    expect(releaseSecretName('shop', 3)).toBe('sh.helm.release.v1.shop.v3')
    expect(asStatus('pending-rollback')).toBe('pending-rollback')
    expect(asStatus('weird')).toBe('unknown')
  })
})

describe('revisionMetaOf', () => {
  it('reads the revision from the labels', () => {
    expect(revisionMetaOf(meta('shop', '3'))).toEqual({
      namespace: 'web', release: 'shop', revision: 3, status: 'deployed', secretName: 'sh.helm.release.v1.shop.v3', resourceVersion: '42', createdAt: '2026-11-29T10:00:00.000Z',
    })
    expect(revisionMetaOf(meta('shop', '1', { creationTimestamp: '2026-11-29T09:00:00Z' }))?.createdAt).toBe('2026-11-29T09:00:00Z')
  })
  it('skips what is not a release secret', () => {
    expect(revisionMetaOf(meta('shop', '0'))).toBeNull()
    expect(revisionMetaOf(meta('shop', 'x'))).toBeNull()
    expect(revisionMetaOf({ ...meta('shop', '1'), labels: { owner: 'other', name: 'shop', version: '1' } })).toBeNull()
    expect(revisionMetaOf({ ...meta('shop', '1'), namespace: undefined })).toBeNull()
    expect(revisionMetaOf(null)).toBeNull()
  })
  it('groups revisions by release, newest first', () => {
    const metas = [meta('shop', '1'), meta('shop', '3'), meta('blog', '1'), meta('shop', '2')].map(m => revisionMetaOf(m)!)
    const g = groupRevisions(metas)
    expect([...g.keys()].sort()).toEqual(['web/blog', 'web/shop'])
    expect(g.get('web/shop')!.map(m => m.revision)).toEqual([3, 2, 1])
  })
})

describe('decodeRelease and summaryOf', () => {
  const rel = {
    name: 'shop',
    namespace: 'web',
    info: { status: 'superseded', description: 'Upgrade complete', last_deployed: '2026-11-29T11:00:00Z' },
    chart: { metadata: { name: 'pxc-demo', version: '0.1.0', appVersion: '1.27' } },
  }
  it('decodes a gzipped and a plain release', () => {
    expect(decodeRelease(encodeRelease(rel))).toEqual(rel)
    expect(decodeRelease(encodeRelease(rel, false))).toEqual(rel)
  })
  it('summarises a revision', () => {
    expect(summaryOf(rel, { revision: 2, status: 'deployed' })).toEqual({
      revision: 2, status: 'superseded', chart: 'pxc-demo', chartVersion: '0.1.0', appVersion: '1.27', description: 'Upgrade complete', updatedAt: '2026-11-29T11:00:00Z',
    })
    expect(summaryOf({}, { revision: 1, status: 'failed', createdAt: '2026-11-29T09:00:00Z' })).toEqual({ revision: 1, status: 'failed', updatedAt: '2026-11-29T09:00:00Z' })
    expect(summaryOf({ info: { description: 'x'.repeat(2000) } }, { revision: 1, status: 'failed' }).description).toHaveLength(1000)
  })
})

describe('a release made to cost', () => {
  it('refuses more values than any chart holds, before reading them', () => {
    const rel = { name: 'shop', namespace: 'web', config: { a: Array.from({ length: MAX_RELEASE_VALUES }, () => ({})) } }
    expect(() => decodeRelease(encodeRelease(rel))).toThrow(ReleaseTooLarge)
  })
  it('gives what it decoded to be counted, and stops when that is refused', () => {
    const rel = { name: 'shop', manifest: 'x'.repeat(5_000) }
    let bytes = 0
    decodeRelease(encodeRelease(rel), chunk => { bytes += chunk.length })
    expect(bytes).toBe(JSON.stringify(rel).length)
    expect(() => decodeRelease(encodeRelease(rel), () => { throw new Error('refused') })).toThrow('refused')
  })
  it('keeps short texts in a summary', () => {
    const s = summaryOf({ chart: { metadata: { name: 'a'.repeat(5_000), version: 'b'.repeat(5_000), appVersion: 'c'.repeat(5_000) } }, info: { description: 'd'.repeat(5_000), last_deployed: 'e'.repeat(5_000) } }, { revision: 1, status: 'deployed' })
    for (const v of [s.chart, s.chartVersion, s.appVersion, s.updatedAt]) expect(v!.length).toBeLessThanOrEqual(256)
    expect(s.description).toHaveLength(1000)
  })
})

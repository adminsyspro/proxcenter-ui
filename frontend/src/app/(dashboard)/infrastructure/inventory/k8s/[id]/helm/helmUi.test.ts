import { describe, it, expect } from 'vitest'
import {
  aspectText, chartLabel, currentRevision, defaultComparison, filterReleases, readErrorKey, releaseKey, releasePath, statusColor,
  type ReleaseRow, type RevisionDetail,
} from './helmUi'

const row = (over: Partial<ReleaseRow>): ReleaseRow => ({ namespace: 'web', name: 'shop', revision: 1, status: 'deployed', revisions: 1, ...over })

describe('helmUi', () => {
  it('colours a status', () => {
    expect(statusColor('deployed')).toBe('success')
    expect(statusColor('failed')).toBe('error')
    expect(statusColor('pending-upgrade')).toBe('warning')
    expect(statusColor('uninstalling')).toBe('warning')
    expect(statusColor('superseded')).toBe('default')
  })
  it('labels a chart', () => {
    expect(chartLabel({ chart: 'nginx', chartVersion: '1.2.3' })).toBe('nginx-1.2.3')
    expect(chartLabel({ chart: 'nginx' })).toBe('nginx')
    expect(chartLabel({})).toBe('')
  })
  it('filters by namespace and by name or chart', () => {
    const rows = [row({}), row({ name: 'blog', chart: 'ghost' }), row({ namespace: 'ops', name: 'mon', chart: 'prometheus' })]
    expect(filterReleases(rows, '', '')).toHaveLength(3)
    expect(filterReleases(rows, 'web', '').map(r => r.name)).toEqual(['shop', 'blog'])
    expect(filterReleases(rows, '', 'PROM').map(r => r.name)).toEqual(['mon'])
    expect(filterReleases(rows, 'web', 'gho').map(r => r.name)).toEqual(['blog'])
  })
  it('builds keys and paths', () => {
    expect(releaseKey(row({}))).toBe('web/shop')
    expect(releasePath('c 1', row({}))).toBe('/api/v1/k8s/clusters/c%201/helm/releases/web/shop')
  })
  it('finds the current revision and the default comparison', () => {
    const revs = [
      { revision: 5, status: 'failed' as const },
      { revision: 4, status: 'deployed' as const },
      { revision: 3, status: 'superseded' as const },
    ]
    expect(currentRevision(revs)).toBe(4)
    expect(currentRevision([{ revision: 2, status: 'failed' as const }])).toBe(2)
    expect(currentRevision([])).toBeNull()
    expect(defaultComparison(revs)).toEqual([3, 4])
    expect(defaultComparison([{ revision: 6, status: 'deployed' as const }, { revision: 5, status: 'failed' as const }, { revision: 4, status: 'superseded' as const }])).toEqual([4, 6])
    expect(defaultComparison([{ revision: 2, status: 'deployed' as const }, { revision: 1, status: 'failed' as const }])).toEqual([1, 2])
    expect(defaultComparison([{ revision: 2, status: 'deployed' as const }, { revision: 1, status: 'superseded' as const }])).toEqual([1, 2])
    expect(defaultComparison([{ revision: 1, status: 'deployed' as const }, { revision: 2, status: 'failed' as const }])).toEqual([2, 1])
    expect(defaultComparison(revs.slice(0, 1))).toBeNull()
  })
  it('picks the compared text and the error key', () => {
    const d = { values: 'a: 1', computedValues: 'a: 1\nb: 2', manifest: null } as unknown as RevisionDetail
    expect(aspectText(d, 'values')).toBe('a: 1')
    expect(aspectText(d, 'computedValues')).toContain('b: 2')
    expect(aspectText(d, 'manifest')).toBe('')
    expect(readErrorKey('forbidden')).toBe('forbidden')
    expect(readErrorKey('weird')).toBe('unreachable')
    expect(readErrorKey(null)).toBe('unreachable')
  })
})

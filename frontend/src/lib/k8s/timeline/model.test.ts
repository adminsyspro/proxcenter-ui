import { describe, expect, it } from 'vitest'
import type { TimelineEntry } from '@/lib/k8s/server/timeline'
import { PERIODS, bucketOf, density, kindName, lanesOf, matches, severityOf, sourceCounts } from './model'

const ev = (at: string, over: Partial<TimelineEntry> = {}): TimelineEntry =>
  ({ source: 'event', at, kind: 'pod', namespace: 'shop', name: 'web-1', type: 'Normal', reason: 'Pulled', message: 'ok', count: 1, ...over }) as TimelineEntry
const rollout = (at: string): TimelineEntry =>
  ({ source: 'rollout', at, kind: 'deployment', namespace: 'shop', name: 'web', revision: 3, change: 'image', images: ['web:2'], previousImages: ['web:1'] }) as TimelineEntry
const action = (at: string, status = 'success'): TimelineEntry =>
  ({ source: 'action', at, kind: 'deployment', namespace: 'shop', name: 'web', action: 'scale', status, details: {} }) as TimelineEntry

const SINCE = Date.parse('2026-12-01T00:00:00Z')

describe('timeline model', () => {
  it('cuts each period into about sixty slots', () => {
    expect(Object.keys(PERIODS)).toEqual(['1h', '24h', '7d', '30d'])
    for (const p of Object.values(PERIODS)) expect(Math.round(p.ms / p.bucketMs)).toBeGreaterThanOrEqual(48)
    expect(bucketOf('2026-12-01T00:31:00Z', SINCE, PERIODS['24h'])).toBe(1)
    expect(bucketOf('2026-11-30T23:59:00Z', SINCE, PERIODS['24h'])).toBe(-1)
    expect(bucketOf('2026-12-02T00:00:00Z', SINCE, PERIODS['24h'])).toBe(47)
  })

  it('grades an entry: failed action and warning event', () => {
    expect(severityOf(ev('x'))).toBe('normal')
    expect(severityOf(ev('x', { type: 'Warning' } as never))).toBe('warning')
    expect(severityOf(action('x', 'failure'))).toBe('error')
    expect(severityOf(rollout('x'))).toBe('normal')
  })

  it('counts the entries and the problems of each slot', () => {
    const d = density([ev('2026-12-01T00:05:00Z'), ev('2026-12-01T00:10:00Z', { type: 'Warning' } as never), ev('2026-12-01T05:00:00Z')], SINCE, PERIODS['24h'])
    expect(d).toHaveLength(48)
    expect(d[0]).toEqual({ total: 2, problems: 1 })
    expect(d[10]).toEqual({ total: 1, problems: 0 })
  })

  it('gives each resource a line, grouped by namespace, the latest active first, its marks per slot', () => {
    const groups = lanesOf([
      ev('2026-12-01T00:05:00Z'), ev('2026-12-01T00:06:00Z', { type: 'Warning' } as never),
      rollout('2026-12-01T03:00:00Z'), action('2026-12-01T03:10:00Z', 'failure'),
      ev('2026-12-01T01:00:00Z', { kind: 'node', namespace: undefined, name: 'cp' } as never),
    ], SINCE, PERIODS['24h'])
    expect(groups.map(g => g.namespace)).toEqual(['', 'shop'])
    const shop = groups[1]
    expect(shop.lanes.map(l => `${l.kind}/${l.name}`)).toEqual(['deployment/web', 'pod/web-1'])
    const pod = shop.lanes[1]
    expect(pod.marks).toEqual([expect.objectContaining({ bucket: 0, count: 2, severity: 'warning', source: 'event' })])
    const deploy = shop.lanes[0]
    expect(deploy.marks.map(m => [m.bucket, m.source, m.severity])).toEqual([[6, 'rollout', 'normal'], [6, 'action', 'error']])
    expect(deploy.marks[1].entries).toHaveLength(1)
  })

  it('draws a repeated event from its first to its last sighting, from the start when it began before', () => {
    const groups = lanesOf([
      ev('2026-12-01T10:00:00Z', { firstAt: '2026-12-01T02:10:00Z', type: 'Warning', count: 40 } as never),
      ev('2026-12-01T12:00:00Z', { name: 'old', firstAt: '2026-11-28T00:00:00Z', count: 9 } as never),
      ev('2026-12-01T13:00:00Z', { name: 'once' } as never),
    ], SINCE, PERIODS['24h'])
    const byName = Object.fromEntries(groups[0].lanes.map(l => [l.name, l.runs]))
    expect(byName['web-1']).toEqual([{ from: 4, to: 20, severity: 'warning' }])
    expect(byName.old).toEqual([{ from: 0, to: 24, severity: 'normal' }])
    expect(byName.once).toEqual([])
  })

  it('keeps one line for a resource whatever the case of its kind', () => {
    const groups = lanesOf([
      ev('2026-12-01T00:05:00Z', { kind: 'kustomization', namespace: 'flux-system', name: 'podinfo' } as never),
      { ...action('2026-12-01T01:00:00Z', 'failure'), kind: 'Kustomization', namespace: 'flux-system', name: 'podinfo' } as TimelineEntry,
    ], SINCE, PERIODS['24h'])
    expect(groups[0].lanes).toHaveLength(1)
    expect(groups[0].lanes[0].kind).toBe('kustomization')
  })

  it('names a kind as Kubernetes writes it', () => {
    expect(['pod', 'statefulset', 'helmrelease', 'gitrepository', 'pvc', 'Application', 'widget'].map(kindName))
      .toEqual(['Pod', 'StatefulSet', 'HelmRelease', 'GitRepository', 'PersistentVolumeClaim', 'Application', 'Widget'])
  })

  it('filters by source, problems, words and a chosen time span', () => {
    const e = ev('2026-12-01T00:05:00Z', { reason: 'BackOff', message: 'restarting', type: 'Warning' } as never)
    const base = { source: 'all' as const, problemsOnly: false, search: '', span: null }
    expect(matches(e, base)).toBe(true)
    expect(matches(e, { ...base, source: 'rollout' })).toBe(false)
    expect(matches(ev('2026-12-01T00:05:00Z'), { ...base, problemsOnly: true })).toBe(false)
    expect(matches(e, { ...base, search: 'backoff' })).toBe(true)
    expect(matches(e, { ...base, search: 'SHOP web' })).toBe(true)
    expect(matches(e, { ...base, search: 'db' })).toBe(false)
    expect(matches(e, { ...base, span: { from: '2026-12-01T00:00:00Z', to: '2026-12-01T00:30:00Z' } })).toBe(true)
    expect(matches(e, { ...base, span: { from: '2026-12-01T00:30:00Z', to: '2026-12-01T01:00:00Z' } })).toBe(false)
  })

  it('counts each source for the filter buttons', () => {
    expect(sourceCounts([ev('a'), ev('b'), rollout('c'), action('d')])).toEqual({ all: 4, event: 2, rollout: 1, action: 1 })
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

const fetchMock = vi.fn()
vi.mock('@/lib/orchestrator/client', () => ({ orchestratorFetch: (...a: unknown[]) => fetchMock(...a) }))

import { fetchFleetProblems, fetchFleetSummary, searchFleet, getMonitoringSettings, saveMonitoringSettings } from './fleet'

beforeEach(() => { fetchMock.mockReset() })

describe('fleet client', () => {
  it('asks the problems of the clusters given, 200 at a time, and merges them', async () => {
    const ids = Array.from({ length: 450 }, (_, i) => `c${i}`)
    fetchMock.mockImplementation(async (path: string) => ({ problems: [{ clusterId: new URLSearchParams(path.split('?')[1]).get('clusters')!.split(',')[0] }] }))
    const r = await fetchFleetProblems(ids)
    expect(r.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(new URLSearchParams(fetchMock.mock.calls[0][0].split('?')[1]).get('clusters')!.split(',')).toHaveLength(200)
    expect(r.problems.map(p => p.clusterId)).toEqual(['c0', 'c200', 'c400'])
  })

  it('asks nothing for no cluster', async () => {
    expect(await fetchFleetSummary([])).toEqual({ ok: true, clusters: [] })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('says when the orchestrator cannot be read', async () => {
    fetchMock.mockRejectedValue(new Error('down'))
    expect((await fetchFleetProblems(['c1'])).ok).toBe(false)
    expect((await searchFleet(['c1'], 'web')).ok).toBe(false)
    expect((await getMonitoringSettings()).ok).toBe(false)
  })

  it('searches with the query, kind and limit, and saves the settings', async () => {
    fetchMock.mockResolvedValueOnce({ objects: [{ clusterId: 'c1', kind: 'pod', name: 'web-1' }], more: true })
    const r = await searchFleet(['c1', 'c2'], 'web', 'pod', 20)
    expect(r).toEqual({ ok: true, objects: [{ clusterId: 'c1', kind: 'pod', name: 'web-1' }], more: true, incomplete: [] })
    const q = new URLSearchParams(fetchMock.mock.calls[0][0].split('?')[1])
    expect([q.get('clusters'), q.get('q'), q.get('kind'), q.get('limit')]).toEqual(['c1,c2', 'web', 'pod', '20'])
    fetchMock.mockResolvedValueOnce({ enabled: true })
    await saveMonitoringSettings({ enabled: true, intervalMinutes: 3, alertsEnabled: true, minSeverity: 'warning', waitMinutes: 10, certWarnDays: 30, certCritDays: 7 })
    expect(fetchMock.mock.calls[1]).toEqual(['/k8s/fleet/settings', { method: 'PUT', body: expect.objectContaining({ intervalMinutes: 3 }) }])
  })

  it('merges the clusters whose index is incomplete, 200 clusters at a time', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => `c${i}`)
    fetchMock.mockImplementation(async (path: string) => {
      const first = new URLSearchParams(path.split('?')[1]).get('clusters')!.split(',')[0]
      return { objects: [], more: false, incomplete: first === 'c0' ? ['c3'] : ['c201'] }
    })
    const r = await searchFleet(ids, 'web')
    expect([...r.incomplete].sort((a, b) => a.localeCompare(b))).toEqual(['c201', 'c3'])
  })
})


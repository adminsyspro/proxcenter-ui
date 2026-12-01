import { beforeEach, describe, expect, it, vi } from 'vitest'

const fetchMock = vi.fn()
vi.mock('@/lib/orchestrator/client', () => ({ orchestratorFetch: (...a: unknown[]) => fetchMock(...a) }))

import { fetchStoredEvents, getEventSettings, saveEventSettings, storedEventEntry } from './storedEvents'

const STORED = { clusterId: 'c1', uid: 'e1', kind: 'Pod', namespace: 'shop', name: 'web-1', type: 'Warning', reason: 'BackOff', message: 'Back-off', count: 7, firstSeen: '2026-12-01T08:00:00Z', lastSeen: '2026-12-01T09:00:00Z' }

beforeEach(() => { fetchMock.mockReset() })

describe('storedEvents', () => {
  it('turns a stored event into a history entry at its last sighting', () => {
    expect(storedEventEntry(STORED)).toEqual({ source: 'event', uid: 'e1', at: '2026-12-01T09:00:00Z', firstAt: '2026-12-01T08:00:00Z', kind: 'pod', namespace: 'shop', name: 'web-1', type: 'Warning', reason: 'BackOff', message: 'Back-off', count: 7 })
  })

  it('writes the time in UTC like every other entry, whatever offset the store answers with', () => {
    expect(storedEventEntry({ ...STORED, lastSeen: '2026-12-01T11:36:34+01:00' }).at).toBe('2026-12-01T10:36:34Z')
  })

  it('reads the stored events of a cluster over a period, for a namespace or all', async () => {
    fetchMock.mockResolvedValue({ events: [STORED] })
    const r = await fetchStoredEvents('c1', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z', 'shop')
    expect(r).toEqual({ ok: true, entries: [storedEventEntry(STORED)], truncated: false })
    expect(fetchMock.mock.calls[0][0]).toBe('/k8s/events?cluster=c1&since=2026-12-01T00%3A00%3A00Z&until=2026-12-02T00%3A00%3A00Z&limit=5000&namespace=shop')
    // An orchestrator that hangs must not hold the history for long: the live events are served without it.
    expect(fetchMock.mock.calls[0][1]).toEqual({ timeout: 8000 })
  })

  it('says when the period holds more events than one read brings', async () => {
    fetchMock.mockResolvedValue({ events: Array.from({ length: 5000 }, (_, i) => ({ ...STORED, uid: `e${i}` })) })
    expect((await fetchStoredEvents('c1', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z')).truncated).toBe(true)
  })

  it('says the store could not be read rather than throwing', async () => {
    fetchMock.mockRejectedValue(new Error('down'))
    expect(await fetchStoredEvents('c1', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z')).toEqual({ ok: false, entries: [], truncated: false })
  })

  it('reads and saves the retention', async () => {
    fetchMock.mockResolvedValueOnce({ retentionDays: 14 }).mockResolvedValueOnce({ retentionDays: 30 })
    expect(await getEventSettings()).toEqual({ ok: true, value: { retentionDays: 14 } })
    expect(await saveEventSettings(30)).toEqual({ ok: true, value: { retentionDays: 30 } })
    expect(fetchMock.mock.calls[1]).toEqual(['/k8s/events/settings', { method: 'PUT', body: { retentionDays: 30 } }])
    fetchMock.mockRejectedValueOnce(new Error('400'))
    expect((await saveEventSettings(500)).ok).toBe(false)
  })
})

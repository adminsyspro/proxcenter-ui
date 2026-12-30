import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import { HistoryView } from './HistoryView'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const SINCE = '2026-12-01T00:00:00.000Z'
const UNTIL = '2026-12-02T00:00:00.000Z'
const ENTRIES = [
  { source: 'event', uid: 'e1', at: '2026-12-01T20:10:00Z', firstAt: '2026-12-01T18:00:00Z', kind: 'pod', namespace: 'shop', name: 'web-1', type: 'Warning', reason: 'BackOff', message: 'Back-off restarting', count: 4 },
  { source: 'event', uid: 'e2', at: '2026-12-01T02:00:00Z', kind: 'pod', namespace: 'shop', name: 'web-1', type: 'Normal', reason: 'Pulled', message: 'pulled', count: 1 },
  { source: 'rollout', at: '2026-12-01T19:00:00Z', kind: 'deployment', namespace: 'shop', name: 'web', revision: 3, change: 'image', images: ['web:2'], previousImages: ['web:1'] },
  { source: 'event', uid: 'e3', at: '2026-12-01T10:00:00Z', kind: 'node', name: 'cp', type: 'Normal', reason: 'NodeReady', message: 'ready', count: 1 },
]

function stub(body: Record<string, unknown> = {}) {
  const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ entries: ENTRIES, partial: false, storedUnavailable: false, since: SINCE, until: UNTIL, ...body }) }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const urls = (m: ReturnType<typeof stub>) => m.mock.calls.map(c => String((c as unknown[])[0]))

describe('HistoryView', () => {
  it('reads the last 24 hours, and another period on demand', async () => {
    const fetchMock = stub()
    renderWithProviders(<HistoryView clusterId="c1" namespace="shop" />)
    await screen.findByText('web-1', {}, { timeout: 3000 }).catch(() => undefined)
    await waitFor(() => expect(urls(fetchMock)[0]).toBe('/api/v1/k8s/clusters/c1/history?period=24h&namespace=shop'))
    fireEvent.click(screen.getByRole('button', { name: '7 d' }))
    await waitFor(() => expect(urls(fetchMock).at(-1)).toContain('period=7d'))
  })

  it('lays each resource on its own line of the timeline, grouped by namespace, the latest active first, and opens it', async () => {
    stub()
    const onOpenResource = vi.fn()
    renderWithProviders(<HistoryView clusterId="c1" onOpenResource={onOpenResource} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Timeline' }))
    const lanes = await screen.findByRole('list', { name: 'Resources' })
    expect(within(lanes).getByText('Cluster-wide')).toBeTruthy()
    expect(within(lanes).getByText('shop')).toBeTruthy()
    const names = within(lanes).getAllByRole('button').map(b => b.textContent)
    expect(names.indexOf('web-1')).toBeLessThan(names.indexOf('web'))
    expect(within(lanes).getByLabelText(/BackOff/)).toBeTruthy()
    // The repeated BackOff is drawn from its first sighting to its last.
    expect(lanes.querySelectorAll('[data-run]')).toHaveLength(1)
    fireEvent.click(within(lanes).getByRole('button', { name: 'web-1' }))
    expect(onOpenResource).toHaveBeenCalledWith('pod', expect.objectContaining({ name: 'web-1', namespace: 'shop' }))
  })

  it('names the kind of each line, and the cluster itself when an action targets it', async () => {
    stub({ entries: [...ENTRIES,
      { source: 'event', uid: 'e4', at: '2026-12-01T21:00:00Z', kind: 'kustomization', namespace: 'shop', name: 'web', type: 'Normal', reason: 'ReconciliationSucceeded', message: 'ok', count: 1 },
      { source: 'action', at: '2026-12-01T22:00:00Z', kind: 'cluster', name: '', action: 'update', status: 'success', details: {} },
    ] })
    renderWithProviders(<HistoryView clusterId="c1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Timeline' }))
    const lanes = await screen.findByRole('list', { name: 'Resources' })
    expect(within(lanes).getByText('Kustomization')).toBeTruthy()
    expect(within(lanes).getAllByText('web')).toHaveLength(2)
    expect(within(lanes).getByText('This cluster')).toBeTruthy()
  })

  it('narrows the history to the words searched and to the problems', async () => {
    stub()
    renderWithProviders(<HistoryView clusterId="c1" />)
    await screen.findByText(/BackOff: Back-off restarting/)
    expect(screen.getByRole('button', { name: 'All (4)' })).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Search the history' }), { target: { value: 'nodeready' } })
    await waitFor(() => expect(screen.queryByText(/BackOff: Back-off restarting/)).toBeNull())
    expect(screen.getByText(/NodeReady: ready/)).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Search the history' }), { target: { value: '' } })
    fireEvent.click(screen.getByRole('switch', { name: 'Problems only' }))
    await waitFor(() => expect(screen.queryByText(/NodeReady: ready/)).toBeNull())
    expect(screen.getByText(/BackOff: Back-off restarting/)).toBeTruthy()
  })

  it('keeps the slot picked on the activity bar, until the selection is cleared', async () => {
    stub()
    renderWithProviders(<HistoryView clusterId="c1" />)
    await screen.findByText(/BackOff: Back-off restarting/)
    const bar = screen.getByRole('group', { name: 'Activity over the period' })
    const slotStart = new Intl.DateTimeFormat('en', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date('2026-12-01T20:00:00Z'))
    fireEvent.click(within(bar).getByRole('button', { name: new RegExp(`^${slotStart}:`) }))
    await waitFor(() => expect(screen.queryByText(/NodeReady: ready/)).toBeNull())
    expect(screen.getByText(/BackOff: Back-off restarting/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Clear the selection' }))
    expect(await screen.findByText(/NodeReady: ready/)).toBeTruthy()
  })

  it('reads again every 30 seconds when asked', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const fetchMock = stub()
    renderWithProviders(<HistoryView clusterId="c1" />)
    await screen.findByText(/BackOff: Back-off restarting/)
    const before = fetchMock.mock.calls.length
    fireEvent.click(screen.getByRole('switch', { name: 'Auto 30 s' }))
    act(() => { vi.advanceTimersByTime(30_000) })
    await waitFor(() => expect(fetchMock.mock.calls.length).toBe(before + 1))
  })

  it('keeps the span picked when the history is read again later', async () => {
    const fetchMock = stub()
    const { rerender } = renderWithProviders(<HistoryView clusterId="c1" refreshTick={0} />)
    await screen.findByText(/BackOff: Back-off restarting/)
    const slotStart = new Intl.DateTimeFormat('en', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date('2026-12-01T20:00:00Z'))
    fireEvent.click(within(screen.getByRole('group', { name: 'Activity over the period' })).getByRole('button', { name: new RegExp(`^${slotStart}:`) }))
    const chip = (await screen.findByRole('button', { name: 'Clear the selection' })).closest('.MuiChip-root')!.textContent
    // Read again 30 minutes later: the period moved, the span did not.
    fetchMock.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ entries: ENTRIES, partial: false, storedUnavailable: false, since: '2026-12-01T00:30:00.000Z', until: '2026-12-02T00:30:00.000Z' }) }))
    rerender(<HistoryView clusterId="c1" refreshTick={1} />)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Clear the selection' }).closest('.MuiChip-root')!.textContent).toBe(chip))
    expect(screen.getByText(/BackOff: Back-off restarting/)).toBeTruthy()
  })

  it('keeps the slots of the period on screen until the next one is read', async () => {
    const fetchMock = stub()
    renderWithProviders(<HistoryView clusterId="c1" />)
    await screen.findByText(/BackOff: Back-off restarting/)
    const bar = () => within(screen.getByRole('group', { name: 'Activity over the period' })).getAllByRole('button')
    expect(bar()).toHaveLength(48)
    fetchMock.mockImplementation(() => new Promise(() => undefined))
    fireEvent.click(screen.getByRole('button', { name: '1 h' }))
    expect(bar()).toHaveLength(48)
  })

  it('says when the cluster does not answer, when the period was cut, and how long events are kept', async () => {
    stub({ liveUnavailable: true, truncated: true, retentionDays: 21 })
    renderWithProviders(<HistoryView clusterId="c1" />)
    expect(await screen.findByText(/cluster did not answer/)).toBeTruthy()
    expect(screen.getByText(/latest entries of the period are shown/)).toBeTruthy()
    expect(screen.getByText(/kept 21 days/)).toBeTruthy()
  })

  it('does not read again while the page is hidden', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const fetchMock = stub()
    renderWithProviders(<HistoryView clusterId="c1" />)
    await screen.findByText(/BackOff: Back-off restarting/)
    const before = fetchMock.mock.calls.length
    fireEvent.click(screen.getByRole('switch', { name: 'Auto 30 s' }))
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    try {
      act(() => { vi.advanceTimersByTime(30_000) })
      expect(fetchMock.mock.calls.length).toBe(before)
    } finally {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
    }
  })

  it('says when only the recent events can be shown', async () => {
    stub({ storedUnavailable: true })
    renderWithProviders(<HistoryView clusterId="c1" />)
    expect(await screen.findByText(/stored history could not be read/)).toBeTruthy()
  })
})

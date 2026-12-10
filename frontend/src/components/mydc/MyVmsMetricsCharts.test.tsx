import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

const fetchRrdBatch = vi.fn()

vi.mock('@/app/(dashboard)/infrastructure/inventory/helpers', async (importOriginal) => ({
  // The rest of the module stays real: the table's VM glyph reads it.
  ...(await importOriginal<Record<string, unknown>>()),
  fetchRrdBatch: (...args: unknown[]) => fetchRrdBatch(...args),
}))
// A count shows after the key, so "2 VMs" reads myVdc.metrics.vmCount:2.
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: { count?: number }) => (values?.count == null ? key : `${key}:${values.count}`),
}))
vi.mock('@/components/ChartContainer', () => ({ default: () => <div data-testid="chart" /> }))

import MyVmsMetricsCharts, { fmtTime, MetricTooltip } from './MyVmsMetricsCharts'

class FakeEventSource {
  static last: FakeEventSource | null = null
  listeners: Record<string, ((ev: MessageEvent) => void)[]> = {}
  closed = false
  constructor(public url: string) { FakeEventSource.last = this }
  addEventListener(type: string, fn: (ev: MessageEvent) => void) { (this.listeners[type] ??= []).push(fn) }
  removeEventListener(type: string, fn: (ev: MessageEvent) => void) { this.listeners[type] = (this.listeners[type] ?? []).filter(f => f !== fn) }
  close() { this.closed = true }
  emit(type: string, data?: unknown) { for (const fn of this.listeners[type] ?? []) fn({ data: JSON.stringify(data) } as MessageEvent) }
}

const cluster = (id: string, guests: Array<{ vmid: number; name: string; template?: boolean }>) =>
  ({ id, nodes: [{ node: 'pve1', guests: guests.map(g => ({ type: 'qemu', status: 'running', ...g })) }] })

let visibility: DocumentVisibilityState = 'visible'

function setVisibility(state: DocumentVisibilityState) {
  visibility = state
  document.dispatchEvent(new Event('visibilitychange'))
}

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })

describe('MyVmsMetricsCharts', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    fetchRrdBatch.mockReset()
    fetchRrdBatch.mockImplementation(async (_c: string, paths: string[]) => new Map(paths.map(p => [p, [{ time: 60, cpu: 0.2 }]])))
    vi.stubGlobal('EventSource', FakeEventSource)
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('reads the RRD once the stream is done, one batch per connection of the vDC', async () => {
    render(<MyVmsMetricsCharts connectionIds={['c1', 'c2']} />)
    const src = FakeEventSource.last!

    act(() => {
      src.emit('cluster', cluster('c1', [{ vmid: 100, name: 'web' }, { vmid: 9000, name: 'tpl', template: true }]))
      src.emit('cluster', cluster('c2', [{ vmid: 200, name: 'app' }]))
      src.emit('cluster', cluster('other', [{ vmid: 300, name: 'foreign' }]))
    })
    expect(fetchRrdBatch).not.toHaveBeenCalled()

    act(() => src.emit('done'))
    await flush()

    expect(src.closed).toBe(true)
    expect(fetchRrdBatch).toHaveBeenCalledTimes(2)
    expect(fetchRrdBatch).toHaveBeenCalledWith('c1', ['/nodes/pve1/qemu/100'], 'hour', expect.any(AbortSignal))
    expect(fetchRrdBatch).toHaveBeenCalledWith('c2', ['/nodes/pve1/qemu/200'], 'hour', expect.any(AbortSignal))
    expect(screen.getAllByTestId('chart')).toHaveLength(4)
    expect(screen.getAllByText('myVdc.metrics.vmCount:2')).toHaveLength(4)
  })

  it('refreshes every minute while the tab is visible and not while it is hidden', async () => {
    render(<MyVmsMetricsCharts connectionIds={['c1']} />)
    act(() => {
      FakeEventSource.last!.emit('cluster', cluster('c1', [{ vmid: 100, name: 'web' }]))
      FakeEventSource.last!.emit('done')
    })
    await flush()
    expect(fetchRrdBatch).toHaveBeenCalledTimes(1)

    await act(async () => { vi.advanceTimersByTime(60_000) })
    expect(fetchRrdBatch).toHaveBeenCalledTimes(2)

    act(() => setVisibility('hidden'))
    await act(async () => { vi.advanceTimersByTime(180_000) })
    expect(fetchRrdBatch).toHaveBeenCalledTimes(2)

    act(() => setVisibility('visible'))
    await flush()
    expect(fetchRrdBatch).toHaveBeenCalledTimes(3)
  })

  it('puts the per-VM table under the charts, with the sizes the inventory sent', async () => {
    fetchRrdBatch.mockImplementation(async (_c: string, paths: string[]) => new Map(paths.map(p => [p, [{ time: 60, cpu: 0.05, mem: 1024 ** 3, maxmem: 8 * 1024 ** 3 }]])))
    render(<MyVmsMetricsCharts connectionIds={['c1']} metrics={['cpu', 'ram']} table="compute" />)
    act(() => {
      FakeEventSource.last!.emit('cluster', {
        id: 'c1',
        nodes: [{ node: 'pve1', guests: [{ vmid: 100, name: 'web', type: 'qemu', status: 'running', maxcpu: 4, maxmem: 8 * 1024 ** 3, maxdisk: 10, diskTotal: 30 }] }],
      })
      FakeEventSource.last!.emit('done')
    })
    await flush()

    const table = screen.getByTestId('vm-insights-compute')

    expect(table.textContent).toContain('web')
    // 4 vCPU at a 5 % peak, 8 GB at a 13 % peak: both flagged.
    expect(table.textContent).toContain('oversizedCpu')
    expect(table.textContent).toContain('oversizedRam')
    expect(screen.getAllByTestId('chart')).toHaveLength(2)
  })

  it('puts the period selector in the header of the last chart, not on a row of its own', () => {
    render(<MyVmsMetricsCharts connectionIds={['c1']} metrics={['cpu', 'ram']} />)
    const selector = screen.getByRole('group', { name: 'myVdc.metrics.rangeLabel' })
    const cards = screen.getAllByText(/myVdc\.metrics\.(cpu|ram)Title/).map(el => el.closest('.MuiPaper-root'))

    expect(cards[0]?.contains(selector)).toBe(false)
    expect(cards[1]?.contains(selector)).toBe(true)
  })

  it('draws no table unless asked', async () => {
    render(<MyVmsMetricsCharts connectionIds={['c1']} />)
    act(() => {
      FakeEventSource.last!.emit('cluster', cluster('c1', [{ vmid: 100, name: 'web' }]))
      FakeEventSource.last!.emit('done')
    })
    await flush()

    expect(screen.queryByTestId('vm-insights-compute')).toBeNull()
  })

  it('charts the clusters an interrupted stream sent', async () => {
    render(<MyVmsMetricsCharts connectionIds={['c1']} />)
    act(() => {
      FakeEventSource.last!.emit('cluster', cluster('c1', [{ vmid: 100, name: 'web' }]))
      FakeEventSource.last!.emit('error')
    })
    await flush()

    expect(fetchRrdBatch).toHaveBeenCalledWith('c1', ['/nodes/pve1/qemu/100'], 'hour', expect.any(AbortSignal))
    expect(screen.getAllByText('myVdc.metrics.vmCount:1')).toHaveLength(4)
  })

  it('drops the answer of a refresh another one replaced', async () => {
    let answerFirst: (m: Map<string, any[]>) => void = () => {}
    fetchRrdBatch.mockImplementationOnce(() => new Promise(resolve => { answerFirst = resolve }))
    render(<MyVmsMetricsCharts connectionIds={['c1']} />)
    act(() => {
      FakeEventSource.last!.emit('cluster', cluster('c1', [{ vmid: 100, name: 'web' }]))
      FakeEventSource.last!.emit('done')
    })
    await flush()

    act(() => setVisibility('hidden'))
    act(() => setVisibility('visible'))
    await flush()
    expect(fetchRrdBatch).toHaveBeenCalledTimes(2)
    expect(fetchRrdBatch.mock.calls[0][3].aborted).toBe(true)

    await act(async () => { answerFirst(new Map()) })
    expect(screen.getAllByText('myVdc.metrics.vmCount:1')).toHaveLength(4)
  })

  it('opens no stream and sends nothing without a connection', async () => {
    FakeEventSource.last = null
    render(<MyVmsMetricsCharts connectionIds={[]} />)
    await flush()

    expect(FakeEventSource.last).toBeNull()
    expect(fetchRrdBatch).not.toHaveBeenCalled()
    expect(screen.getAllByText('myVdc.metrics.noData')).toHaveLength(4)
  })

  it('reads the chosen period from Proxmox and offers one hour to twelve months', async () => {
    render(<MyVmsMetricsCharts connectionIds={['c1']} metrics={['net']} />)
    act(() => {
      FakeEventSource.last!.emit('cluster', cluster('c1', [{ vmid: 100, name: 'web' }]))
      FakeEventSource.last!.emit('done')
    })
    await flush()
    expect(fetchRrdBatch).toHaveBeenLastCalledWith('c1', ['/nodes/pve1/qemu/100'], 'hour', expect.anything())
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual([
      'myVdc.metrics.range1h', 'vdcUsageHistory.range24h', 'vdcUsageHistory.range7d', 'vdcUsageHistory.range30d', 'vdcUsageHistory.range12m',
    ])
    fireEvent.click(screen.getByRole('button', { name: 'vdcUsageHistory.range7d' }))
    await flush()
    expect(fetchRrdBatch).toHaveBeenLastCalledWith('c1', ['/nodes/pve1/qemu/100'], 'week', expect.anything())
    expect(screen.getByRole('button', { name: 'vdcUsageHistory.range7d' })).toHaveAttribute('aria-pressed', 'true')
  })
})

describe('fmtTime', () => {
  const ts = new Date(2026, 11, 10, 15, 7).getTime() / 1000

  it('shows the time within a day, the day and hour over a week or a month, the day over a year', () => {
    expect(fmtTime(ts, 'hour')).toBe('15:07')
    expect(fmtTime(ts, 'day')).toBe('15:07')
    expect(fmtTime(ts, 'week')).toBe('10/12 15h')
    expect(fmtTime(ts, 'month')).toBe('10/12 15h')
    expect(fmtTime(ts, 'year')).toBe('10/12')
  })
})

describe('MetricTooltip', () => {
  afterEach(cleanup)

  const spec = { title: 'Net', icon: 'ri-x', headerBg: '#000', valueFormatter: (v: number) => `${v} B/s`, zeroLabel: (n: number) => `${n} at 0 B/s` }
  const entry = (name: string, value: number | null) => ({ dataKey: name, name, value, color: '#fff' })

  it('lists the busiest VMs first and counts the VMs at zero on one line', () => {
    render(<MetricTooltip active label="15:45" spec={spec} payload={[entry('a', 0), entry('b', 41), entry('c', null), entry('d', 7), entry('e', 0)]} />)
    const lines = screen.getAllByText(/^(b|d|a|e)$|at 0 B\/s$/).map(e => e.textContent)
    expect(lines).toEqual(['b', 'd', '2 at 0 B/s'])
  })

  it('shows only the zero line when every VM is idle', () => {
    render(<MetricTooltip active label="15:45" spec={spec} payload={[entry('a', 0), entry('b', 0)]} />)
    expect(screen.getByText('2 at 0 B/s')).toBeTruthy()
    expect(screen.queryByText('a')).toBeNull()
  })
})

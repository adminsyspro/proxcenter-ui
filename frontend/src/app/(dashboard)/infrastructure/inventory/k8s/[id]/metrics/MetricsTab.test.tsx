import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import { MetricsTab } from './MetricsTab'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const POD = {
  cpu: [{ name: 'app', points: [[1700000000, 0.1], [1700000015, 0.2]] }],
  memory: [{ name: 'app', points: [[1700000000, 100 * 2 ** 20], [1700000015, 120 * 2 ** 20]] }],
  restarts: [{ at: 1700000015, pod: 'web-1', container: 'app' }],
  ooms: [{ at: 1700000015, pod: 'web-1', container: 'app' }],
  requests: { app: { cpu: 0.25, memory: 128 * 2 ** 20 } },
  limits: {},
}

function stub(body: unknown) {
  const f = vi.fn(async (_url: string) => ({ ok: true, status: 200, json: async () => body }))
  vi.stubGlobal('fetch', f)
  return f
}

describe('MetricsTab', () => {
  it('reads a pod over an hour, then over the period picked', async () => {
    const f = stub(POD)
    renderWithProviders(<MetricsTab clusterId="c1" kind="pod" namespace="shop" name="web-1" />)
    await screen.findByText('CPU')
    expect(String(f.mock.calls[0][0])).toBe('/api/v1/k8s/clusters/c1/metrics/series?kind=pod&namespace=shop&name=web-1&period=1h')
    fireEvent.click(screen.getByRole('button', { name: '7 d' }))
    await waitFor(() => expect(String(f.mock.calls.at(-1)?.[0])).toContain('period=7d'))
  })

  it('names the requests, says when there is no limit, and lists the restarts and out-of-memory kills', async () => {
    stub(POD)
    renderWithProviders(<MetricsTab clusterId="c1" kind="pod" namespace="shop" name="web-1" />)
    expect(await screen.findByText(/app: request 250m/)).toBeTruthy()
    expect(screen.getAllByText(/no limit/).length).toBeGreaterThan(0)
    expect(screen.getByText(/1 restart/)).toBeTruthy()
    expect(screen.getByText(/1 out-of-memory kill/)).toBeTruthy()
  })

  it('says when one of the charts has no point, for instance a container that never lives long enough for a CPU rate', async () => {
    stub({ ...POD, cpu: [] })
    renderWithProviders(<MetricsTab clusterId="c1" kind="pod" namespace="shop" name="web-1" />)
    expect(await screen.findByText('No data over this period.')).toBeTruthy()
    expect(screen.getAllByText(/app: request/)).toHaveLength(2)
  })

  it('names a certificate problem instead of calling Prometheus unreachable', async () => {
    stub({ error: 'tls', cpu: [], memory: [] })
    renderWithProviders(<MetricsTab clusterId="c1" kind="pod" namespace="shop" name="web-1" />)
    expect(await screen.findByText(/certificate/)).toBeTruthy()
  })

  it('explains a cluster without Prometheus, with a way to set the source', async () => {
    stub({ error: 'no_prometheus', cpu: [], memory: [] })
    renderWithProviders(<MetricsTab clusterId="c1" kind="pod" namespace="shop" name="web-1" canManage />)
    expect(await screen.findByText(/No Prometheus was found/)).toBeTruthy()
    expect(screen.getByRole('button', { name: /Source/ })).toBeTruthy()
  })

  it('shows a workload total with what it asks, and says when older revisions are gone', async () => {
    stub({ cpuSum: [{ name: 'total', points: [[1, 0.5]] }], memSum: [{ name: 'total', points: [[1, 2 ** 20]] }], cpuByPod: [{ name: 'web-a', points: [[1, 0.5]] }], memByPod: [], restarts: [], ooms: [], requestedTotal: { cpu: 0.3 }, olderRevisions: true })
    renderWithProviders(<MetricsTab clusterId="c1" kind="deployment" namespace="shop" name="web" />)
    expect(await screen.findByText(/requested in total 300m/)).toBeTruthy()
    expect(screen.getByText(/older revisions/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'By pod' }))
    expect(await screen.findByText('web-a')).toBeTruthy()
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import type { Application, AppInstance } from '@/lib/k8s/applications/model'
import { ApplicationsView } from './ApplicationsView'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const inst = (namespace: string, over: Partial<AppInstance> = {}): AppInstance =>
  ({ namespace, health: 'healthy', ready: 1, desired: 1, versions: ['1.0'], workloads: [{ kind: 'deployment', name: 'web', namespace, uid: `uid-${namespace}`, ready: 1, desired: 1, health: 'healthy' }], ...over })
const app = (name: string, over: Partial<Application> = {}): Application => ({
  name, source: 'label', class: 'service', health: 'healthy', system: false, ready: 1, desired: 1,
  envs: [], versions: ['1.0'], instances: [inst('shop')], workloadCounts: { deployment: 1 }, ...over,
})

const APPS = [
  app('broken', { health: 'unhealthy', ready: 0, instances: [inst('shop', { health: 'unhealthy', ready: 0 })] }),
  app('shop', { source: 'helm', envs: ['dev', 'prod'], versions: ['1.0', '2.0'], instances: [inst('shop-dev', { env: 'dev', sourceRef: { tool: 'helm', name: 'shop', namespace: 'shop-dev' } }), inst('shop-prod', { env: 'prod' })], workloadCounts: { deployment: 2 } }),
  app('worker', { class: 'worker' }),
  app('backup', { class: 'job', ready: 0, desired: 0, workloadCounts: { cronjob: 1 } }),
  app('coredns', { system: true, source: 'ungrouped', instances: [inst('kube-system')] }),
]

function stub(body: unknown, ok = true) {
  const fetchMock = vi.fn(async () => ({ ok, status: ok ? 200 : 502, json: async () => body }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function render(over: { namespace?: string } = {}) {
  const onOpenResource = vi.fn()
  const onOpenView = vi.fn()
  renderWithProviders(<ApplicationsView clusterId="c1" namespace={over.namespace ?? ''} onOpenResource={onOpenResource} onOpenView={onOpenView} />)
  return { onOpenResource, onOpenView }
}

describe('ApplicationsView', () => {
  it('scrolls the list alone: the filters stay in place beside it', async () => {
    stub({ applications: APPS, truncated: [] })
    render()
    const row = await screen.findByRole('button', { name: /^broken/ })
    const filters = screen.getByRole('region', { name: 'Filters' })
    const list = screen.getByRole('region', { name: 'Application list' })
    expect(list.contains(row)).toBe(true)
    expect(list.contains(filters)).toBe(false)
    expect(getComputedStyle(list).overflowY).toBe('auto')
    expect(getComputedStyle(filters).overflowY).toBe('auto')
  })

  it('counts the applications by health and lists them, system ones hidden', async () => {
    const fetchMock = stub({ applications: APPS, truncated: [] })
    render()
    expect(await screen.findByRole('button', { name: /^broken/ })).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/k8s/clusters/c1/applications', expect.anything())
    expect(within(screen.getByRole('group', { name: 'Applications' })).getByText('4')).toBeTruthy()
    expect(within(screen.getByRole('group', { name: 'Unhealthy' })).getByText('1')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^coredns/ })).toBeNull()
    expect(screen.getByText('2 instances')).toBeTruthy()
    expect(screen.getByText('2 versions')).toBeTruthy()
  })

  it('filters by facet, by search, and shows the system applications on request', async () => {
    stub({ applications: APPS, truncated: [] })
    render()
    await screen.findByRole('button', { name: /^broken/ })
    fireEvent.click(screen.getByRole('checkbox', { name: /^Worker/ }))
    expect(screen.queryByRole('button', { name: /^broken/ })).toBeNull()
    expect(screen.getByRole('button', { name: /^worker/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox', { name: /^Worker/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search' }), { target: { value: 'shop-prod' } })
    expect(screen.getAllByRole('button', { name: /^(broken|shop|worker),/ }).map(b => b.getAttribute('aria-label')?.split(',')[0])).toEqual(['shop'])
    fireEvent.change(screen.getByRole('textbox', { name: 'Search' }), { target: { value: '' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /^Show system namespaces/ }))
    expect(screen.getByRole('button', { name: /^coredns/ })).toBeTruthy()
  })

  it('opens an application in a side panel, its workloads and its release', async () => {
    stub({ applications: APPS, truncated: [] })
    const { onOpenResource, onOpenView } = render()
    fireEvent.click(await screen.findByRole('button', { name: /^shop/ }))
    const panel = await screen.findByRole('dialog')
    expect(within(panel).getByText('shop-dev')).toBeTruthy()
    fireEvent.click(within(panel).getAllByRole('button', { name: /^web/ })[0])
    expect(onOpenResource).toHaveBeenCalledWith('deployment', expect.objectContaining({ name: 'web', namespace: 'shop-dev', uid: 'uid-shop-dev' }))
    fireEvent.click(await screen.findByRole('button', { name: /^shop/ }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Show the Helm releases of shop-dev' }))
    expect(onOpenView).toHaveBeenCalledWith('helm', 'shop-dev')
  })

  it('keeps to the namespace chosen in the explorer', async () => {
    stub({ applications: APPS, truncated: [] })
    render({ namespace: 'shop-prod' })
    expect(await screen.findByRole('button', { name: /^shop/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^broken/ })).toBeNull()
  })

  it('says a list stopped at its cap, and when the applications cannot be read', async () => {
    stub({ applications: APPS, truncated: ['job'] })
    render()
    expect(await screen.findByText('Incomplete list: Job stopped at the first 500.')).toBeTruthy()
    cleanup()
    stub({ error: 'forbidden' }, false)
    render()
    await waitFor(() => expect(screen.getByText('The applications could not be read.')).toBeTruthy())
  })

  it('keeps a ticked value in view at 0, and clears every filter at once', async () => {
    stub({ applications: APPS, truncated: [] })
    render()
    await screen.findByRole('button', { name: /^broken/ })
    fireEvent.click(screen.getByRole('checkbox', { name: /^Helm/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search' }), { target: { value: 'broken' } })
    expect(screen.getByRole('checkbox', { name: /^Helm/ })).toBeTruthy()
    expect(screen.getByText('No application matches.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Clear the filters' }))
    expect(screen.getByRole('button', { name: /^broken/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Clear the filters' })).toBeNull()
  })

  it('shows a dash rather than 0/0 for an application with nothing to run', async () => {
    stub({ applications: APPS, truncated: [] })
    render()
    const row = await screen.findByRole('button', { name: /^backup/ })
    expect(within(row).queryByText('0/0')).toBeNull()
  })

  it('brings the page back in range when a refresh shortens the list', async () => {
    const many = Array.from({ length: 30 }, (_, i) => app(`app-${String(i).padStart(2, '0')}`))
    const fetchMock = stub({ applications: many, truncated: [] })
    const props = { clusterId: 'c1', namespace: '', onOpenResource: vi.fn(), onOpenView: vi.fn() }
    const { rerender } = renderWithProviders(<ApplicationsView {...props} refreshTick={0} />)
    await screen.findByRole('button', { name: /^app-00/ })
    fireEvent.click(screen.getByRole('button', { name: /next page/i }))
    expect(await screen.findByRole('button', { name: /^app-29/ })).toBeTruthy()
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ applications: many.slice(0, 5), truncated: [] }) } as never)
    rerender(<ApplicationsView {...props} refreshTick={1} />)
    expect(await screen.findByRole('button', { name: /^app-04/ })).toBeTruthy()
  })
})

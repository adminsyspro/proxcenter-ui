import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import { HelmView } from './HelmView'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

type Answer = { status?: number; body: unknown }
function stub(routes: Record<string, Answer | (() => Answer)>) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`
    const hit = Object.entries(routes).filter(([k]) => key.startsWith(k)).sort((a, b) => b[0].length - a[0].length)[0]
    const raw = hit?.[1] ?? { status: 404, body: { error: 'not_found' } }
    const a = typeof raw === 'function' ? raw() : raw
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const BASE = '/api/v1/k8s/clusters/c1/helm'
const releases = {
  releases: [
    { namespace: 'pxc-helm', name: 'shop', revision: 4, status: 'deployed', revisions: 4, chart: 'pxc-demo', chartVersion: '0.1.0', appVersion: '1.27', updatedAt: new Date().toISOString() },
    { namespace: 'kube-system', name: 'traefik', revision: 1, status: 'failed', revisions: 1, chart: 'traefik', chartVersion: '41.6.1', appVersion: 'v3.7' },
    { namespace: 'pxc-helm', name: 'blog', revision: 1, status: 'deployed', revisions: 1, pending: true },
  ],
  truncated: true,
}
const history = {
  revisions: [
    { revision: 4, status: 'deployed', chartVersion: '0.1.0', appVersion: '1.27', description: 'Upgrade complete' },
    { revision: 3, status: 'superseded', chartVersion: '0.1.0', appVersion: '1.27', description: 'Upgrade complete' },
  ],
}
const detail = (rev: number, tag: string) => ({
  revision: rev, status: 'deployed', namespace: 'pxc-helm', name: 'shop', notes: `shop runs nginx:${tag}`,
  values: `image:\n  tag: ${tag}\n`, computedValues: `image:\n  repository: nginx\n  tag: ${tag}\nreplicaCount: 1\n`,
  manifest: `kind: Deployment\nimage: nginx:${tag}\n`, hooks: [{ name: 'shop-hook', kind: 'Job', events: ['post-rollback'] }],
})

describe('HelmView', () => {
  it('lists the releases, filters them by namespace and search, warns when truncated', async () => {
    stub({ [`GET ${BASE}/releases`]: { body: releases } })
    const { rerender } = renderWithProviders(<HelmView clusterId="c1" namespace="" canManage />)
    expect(await screen.findByText('shop')).toBeTruthy()
    expect(screen.getByText('pxc-demo-0.1.0')).toBeTruthy()
    expect(screen.getByText('Reading…')).toBeTruthy()
    expect(screen.getByText(/Only the first 500 release secrets/)).toBeTruthy()
    expect(screen.getAllByText('Deployed')).toHaveLength(2)
    expect(screen.getByText('Failed')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Search a release or chart' }), { target: { value: 'traef' } })
    expect(screen.queryByText('shop')).toBeNull()
    expect(screen.getByText('traefik')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Search a release or chart' }), { target: { value: '' } })
    rerender(<HelmView clusterId="c1" namespace="kube-system" canManage />)
    expect(screen.queryByText('shop')).toBeNull()
  })

  it('shows the read error and the empty state', async () => {
    stub({ [`GET ${BASE}/releases`]: { status: 403, body: { error: 'forbidden' } } })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage />)
    expect(await screen.findByText('The cluster credential may not read secrets.')).toBeTruthy()
    cleanup()
    stub({ [`GET ${BASE}/releases`]: { body: { releases: [], truncated: false } } })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage />)
    expect(await screen.findByText('No Helm release in this cluster.')).toBeTruthy()
  })

  it('opens a release: history, values user and computed, manifest with hooks, notes, compare', async () => {
    stub({
      [`GET ${BASE}/releases`]: { body: releases },
      [`GET ${BASE}/releases/pxc-helm/shop`]: { body: history },
      [`GET ${BASE}/releases/pxc-helm/shop/revisions/4`]: { body: detail(4, '1.29') },
      [`GET ${BASE}/releases/pxc-helm/shop/revisions/3`]: { body: detail(3, '1.28') },
    })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage={false} />)
    fireEvent.click(await screen.findByText('shop'))
    const drawer = await screen.findByRole('presentation')
    expect(await within(drawer).findAllByText('Upgrade complete')).toHaveLength(2)
    expect(within(drawer).queryByRole('button', { name: 'Uninstall' })).toBeNull()
    expect(within(drawer).queryByRole('button', { name: /Roll back/ })).toBeNull()

    fireEvent.click(within(drawer).getByRole('tab', { name: 'Values' }))
    expect(await within(drawer).findByText(/tag: 1\.29/)).toBeTruthy()
    fireEvent.click(within(drawer).getByRole('button', { name: 'Computed' }))
    expect(within(drawer).getByText(/replicaCount: 1/)).toBeTruthy()

    fireEvent.click(within(drawer).getByRole('tab', { name: 'Manifest' }))
    expect(within(drawer).getByText(/kind: Deployment/)).toBeTruthy()
    expect(within(drawer).getByText(/Job\/shop-hook \(post-rollback\)/)).toBeTruthy()

    fireEvent.click(within(drawer).getByRole('tab', { name: 'Notes' }))
    expect(within(drawer).getByText('shop runs nginx:1.29')).toBeTruthy()

    fireEvent.click(within(drawer).getByRole('tab', { name: 'Compare' }))
    expect(await within(drawer).findByText('1 line differs.')).toBeTruthy()
    expect(within(drawer).getByText('Revision 3')).toBeTruthy()
  })

  it('rolls back from the history and follows the operation until it ends', async () => {
    let polls = 0
    const fetchMock = stub({
      [`GET ${BASE}/releases`]: { body: releases },
      [`GET ${BASE}/releases/pxc-helm/shop`]: { body: history },
      [`POST ${BASE}/releases/pxc-helm/shop/rollback`]: { status: 202, body: { id: 'op1', kind: 'rollback', status: 'running' } },
      [`GET ${BASE}/operations/op1`]: () => ({ body: { id: 'op1', kind: 'rollback', status: polls++ ? 'succeeded' : 'running' } }),
    })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage />)
    fireEvent.click(await screen.findByText('shop'))
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back to revision 3' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('4 to 3')).toBeTruthy()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Roll back' }))
    expect(await within(dialog).findByText('Rolling back…')).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(4_500) })
    await waitFor(() => expect(within(dialog).getByText('Rollback done.')).toBeTruthy())
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!
    expect(JSON.parse(post[1]!.body as string)).toEqual({ revision: 3 })
    // The release list and the history are read again.
    expect(fetchMock.mock.calls.filter(([u, init]) => u === `${BASE}/releases` && !init?.method).length).toBeGreaterThanOrEqual(2)
  })

  it('uninstalls, keeping the history when asked, and shows a failure with Helm\'s error', async () => {
    const fetchMock = stub({
      [`GET ${BASE}/releases`]: { body: releases },
      [`GET ${BASE}/releases/pxc-helm/shop`]: { body: history },
      [`POST ${BASE}/releases/pxc-helm/shop/uninstall`]: { status: 202, body: { id: 'op2', kind: 'uninstall', status: 'running' } },
      [`GET ${BASE}/operations/op2`]: { body: { id: 'op2', kind: 'uninstall', status: 'failed', error: 'hook timed out' } },
    })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage />)
    fireEvent.click(await screen.findByText('shop'))
    fireEvent.click(await screen.findByRole('button', { name: 'Uninstall' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('switch'))
    expect(within(dialog).getByText(/keeps its history/)).toBeTruthy()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Uninstall' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(2_500) })
    await waitFor(() => expect(dialog.textContent).toContain('Uninstall failed: hook timed out'), { timeout: 3000 })
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!
    expect(JSON.parse(post[1]!.body as string)).toEqual({ keepHistory: true })
  })

  it('shows the refusal of the start', async () => {
    stub({
      [`GET ${BASE}/releases`]: { body: releases },
      [`GET ${BASE}/releases/pxc-helm/shop`]: { body: history },
      [`POST ${BASE}/releases/pxc-helm/shop/rollback`]: { status: 409, body: { error: 'release_busy', message: 'an operation on this release is still running' } },
    })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage />)
    fireEvent.click(await screen.findByText('shop'))
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back to revision 3' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Roll back' }))
    expect(await within(dialog).findByText('Rollback failed: an operation on this release is still running')).toBeTruthy()
  })

  it('offers the catalog: an install button with the manage right, a plain link without', async () => {
    stub({ [`GET ${BASE}/releases`]: { body: releases } })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage />)
    expect(await screen.findByRole('button', { name: 'Install a chart' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Browse the catalog' })).toBeNull()
    cleanup()
    stub({ [`GET ${BASE}/releases`]: { body: releases } })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage={false} />)
    expect(await screen.findByRole('button', { name: 'Browse the catalog' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Install a chart' })).toBeNull()
  })

  it('reads the release list again when the catalog is closed (a failed install left a release)', async () => {
    const fetchMock = stub({ [`GET ${BASE}/releases`]: { body: releases }, [`GET /api/v1/k8s/clusters/c1/gitops`]: { body: { rows: [] } } })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Install a chart' }))
    const dialog = await screen.findByRole('dialog')
    const listReads = () => fetchMock.mock.calls.filter(([u, init]) => u === `${BASE}/releases` && !init?.method).length
    const before = listReads()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(listReads()).toBe(before + 1))
  })

  it('installs from the catalog: the status window replaces the sheet, Open the release closes it and reads the list again', async () => {
    const C = '/api/v1/k8s/clusters/c1'
    const pkg = {
      id: 'p1', name: 'grafana', description: 'Dashboards', version: '8.5.0', appVersion: '11.2.0', logoImageId: '', stars: 1,
      official: false, signed: true, deprecated: false, hasSchema: false,
      repo: { name: 'grafana', displayName: 'Grafana', organization: 'grafana', official: false, verifiedPublisher: true },
    }
    const fetchMock = stub({
      [`GET ${BASE}/releases`]: { body: releases },
      [`GET ${C}/gitops`]: { body: { rows: [] } },
      [`GET ${C}/infra`]: { status: 404, body: null },
      [`GET ${C}/resources?kind=namespace`]: { body: { items: [{ name: 'default' }] } },
      [`GET ${BASE}/catalog/search`]: { body: { packages: [pkg], total: 1 } },
      [`GET ${BASE}/catalog/package`]: { body: { ...pkg, readme: '', versions: [], images: [] } },
      [`POST ${BASE}/chart/inspect`]: { body: { name: 'grafana', version: '8.5.0', appVersion: '11.2.0', kubeVersion: '', dependencies: [], values: 'replicas: 1\n', schema: '', digest: 'sha256:x' } },
      [`POST ${BASE}/releases`]: { status: 202, body: { id: 'op9', status: 'queued' } },
      [`GET ${BASE}/operations/op9`]: { body: { id: 'op9', status: 'succeeded' } },
      [`GET ${BASE}/releases/default/grafana/progress`]: { body: { pods: [{ name: 'grafana-5d-x', phase: 'Running', ready: 1, total: 1, reason: null }], volumes: [], events: [] } },
    })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Install a chart' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search the catalog' }), { target: { value: 'grafana' } })
    fireEvent.click(await screen.findByText('Dashboards'))
    const install = await screen.findByRole('button', { name: 'Install' }) as HTMLButtonElement
    await waitFor(() => expect(install.disabled).toBe(false))
    fireEvent.click(install)
    const open = await screen.findByRole('button', { name: 'Open the release' })
    expect(screen.getByText('Installing grafana')).toBeTruthy()
    expect(screen.getByRole('dialog').className).toContain('MuiDialog-paperWidthSm')
    expect(await screen.findByText('grafana-5d-x')).toBeTruthy()
    const listReads = () => fetchMock.mock.calls.filter(([u, init]) => u === `${BASE}/releases` && !init?.method).length
    const before = listReads()
    fireEvent.click(open)
    await waitFor(() => expect(screen.queryByText('Installing grafana')).toBeNull())
    await waitFor(() => expect(listReads()).toBe(before + 1))
  })

  it('offers Update to a manager and opens the upgrade dialog', async () => {
    stub({
      [`GET ${BASE}/releases`]: { body: releases },
      [`GET ${BASE}/releases/pxc-helm/shop`]: { body: history },
      [`GET ${BASE}/releases/pxc-helm/shop/source`]: { body: { source: null, values: '' } },
      [`GET ${BASE}/catalog/search`]: { body: { packages: [], total: 0 } },
    })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage />)
    fireEvent.click(await screen.findByText('shop'))
    fireEvent.click(await screen.findByRole('button', { name: 'Update' }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('No chart of this name in Artifact Hub')).toBeTruthy()
  })

  it('reads the release and the list again when the upgrade dialog is closed', async () => {
    const fetchMock = stub({
      [`GET ${BASE}/releases`]: { body: releases },
      [`GET ${BASE}/releases/pxc-helm/shop`]: { body: history },
      [`GET ${BASE}/releases/pxc-helm/shop/source`]: { body: { source: null, values: '' } },
      [`GET ${BASE}/catalog/search`]: { body: { packages: [], total: 0 } },
    })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage />)
    fireEvent.click(await screen.findByText('shop'))
    fireEvent.click(await screen.findByRole('button', { name: 'Update' }))
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText('No chart of this name in Artifact Hub')
    const reads = (u: string) => fetchMock.mock.calls.filter(([url, init]) => url === u && !init?.method).length
    const list = reads(`${BASE}/releases`)
    const release = reads(`${BASE}/releases/pxc-helm/shop`)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(reads(`${BASE}/releases/pxc-helm/shop`)).toBe(release + 1))
    await waitFor(() => expect(reads(`${BASE}/releases`)).toBe(list + 1))
  })

  it('shows no Update button without the manage right', async () => {
    stub({ [`GET ${BASE}/releases`]: { body: releases }, [`GET ${BASE}/releases/pxc-helm/shop`]: { body: history } })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage={false} />)
    fireEvent.click(await screen.findByText('shop'))
    await screen.findAllByText('Upgrade complete')
    expect(screen.queryByRole('button', { name: 'Update' })).toBeNull()
  })

  it('a project member installs, and changes only the releases of the namespaces it writes in', async () => {
    stub({ [`GET ${BASE}/releases`]: { body: releases }, [`GET ${BASE}/releases/pxc-helm/shop`]: { body: history }, [`GET ${BASE}/releases/kube-system/traefik`]: { body: history } })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage={false} writeNamespaces={['pxc-helm']} />)
    expect(await screen.findByRole('button', { name: 'Install a chart' })).toBeTruthy()
    fireEvent.click(await screen.findByText('shop'))
    expect(await screen.findByRole('button', { name: 'Update' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Uninstall' })).toBeTruthy()
    cleanup()
    stub({ [`GET ${BASE}/releases`]: { body: releases }, [`GET ${BASE}/releases/kube-system/traefik`]: { body: history } })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage={false} writeNamespaces={['pxc-helm']} />)
    fireEvent.click(await screen.findByText('traefik'))
    await screen.findAllByText('Upgrade complete')
    expect(screen.queryByRole('button', { name: 'Update' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Uninstall' })).toBeNull()
  })

  it('says why a project member\'s rollback is refused', async () => {
    stub({
      [`GET ${BASE}/releases`]: { body: releases },
      [`GET ${BASE}/releases/pxc-helm/shop`]: { body: history },
      [`POST ${BASE}/releases/pxc-helm/shop/rollback`]: { status: 403, body: { error: 'member_read_only' } },
    })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage={false} writeNamespaces={['pxc-helm']} />)
    fireEvent.click(await screen.findByText('shop'))
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back to revision 3' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Roll back' }))
    expect(await within(dialog).findByText(/Rollback failed: Your role in this namespace reads only/)).toBeTruthy()
  })

  it('leaves a brick release to the infrastructure bricks', async () => {
    const onOpenInfra = vi.fn()
    stub({
      [`GET ${BASE}/releases`]: { body: { releases: [{ namespace: 'metallb-system', name: 'metallb', revision: 1, status: 'deployed', revisions: 1, chart: 'metallb', chartVersion: '0.14.9' }], truncated: false } },
      [`GET ${BASE}/releases/metallb-system/metallb`]: { body: history },
    })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage onOpenInfra={onOpenInfra} />)
    fireEvent.click(await screen.findByText('metallb'))
    expect(await screen.findByText('Managed by the infrastructure bricks')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Update' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open the infrastructure bricks' }))
    expect(onOpenInfra).toHaveBeenCalled()
  })

  it('tells a viewer that a brick release belongs to the infrastructure bricks, without Update', async () => {
    const onOpenInfra = vi.fn()
    stub({
      [`GET ${BASE}/releases`]: { body: { releases: [{ namespace: 'metallb-system', name: 'metallb', revision: 1, status: 'deployed', revisions: 1, chart: 'metallb', chartVersion: '0.14.9' }], truncated: false } },
      [`GET ${BASE}/releases/metallb-system/metallb`]: { body: history },
    })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage={false} onOpenInfra={onOpenInfra} />)
    fireEvent.click(await screen.findByText('metallb'))
    expect(await screen.findByText('Managed by the infrastructure bricks')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Update' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Open the infrastructure bricks' })).toBeTruthy()
    cleanup()
    stub({
      [`GET ${BASE}/releases`]: { body: { releases: [{ namespace: 'metallb-system', name: 'metallb', revision: 1, status: 'deployed', revisions: 1, chart: 'metallb', chartVersion: '0.14.9' }], truncated: false } },
      [`GET ${BASE}/releases/metallb-system/metallb`]: { body: history },
    })
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage={false} />)
    fireEvent.click(await screen.findByText('metallb'))
    expect(await screen.findByText('Managed by the infrastructure bricks')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Open the infrastructure bricks' })).toBeNull()
  })
})

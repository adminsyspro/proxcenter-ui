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
})

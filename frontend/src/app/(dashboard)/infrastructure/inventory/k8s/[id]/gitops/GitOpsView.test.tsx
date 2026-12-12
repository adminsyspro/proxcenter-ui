import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import lab from '@/lib/k8s/gitops/__fixtures__/lab-k3s.json'
import { buildDetail, buildRows, type ListedObjects } from '@/lib/k8s/gitops/model'
import { GitOpsView } from './GitOpsView'
import { actionErrorKey, followDone, readErrorKey, shortSource } from './gitopsUi'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

type Answer = { status?: number; body: unknown }
function stub(routes: Record<string, Answer | (() => Answer)>) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`
    const hit = Object.entries(routes).filter(([k]) => key === k || key.startsWith(`${k}?`)).sort((a, b) => b[0].length - a[0].length)[0]
    const raw = hit?.[1] ?? { status: 404, body: { error: 'not_found' } }
    const a = typeof raw === 'function' ? raw() : raw
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const BASE = '/api/v1/k8s/clusters/c1/gitops'
const rows = buildRows(lab as unknown as ListedObjects)
const list = { argocd: true, flux: true, rows, truncated: false, failed: [] }
const obj = (kind: keyof typeof lab, name: string): any => structuredClone((lab as any)[kind].find((o: any) => o.metadata.name === name))
async function findDrawer(): Promise<HTMLElement> {
  await waitFor(() => expect(document.querySelector('.MuiDrawer-paper')).toBeTruthy())
  return document.querySelector('.MuiDrawer-paper') as HTMLElement
}

describe('GitOpsView', () => {
  it('lists Argo CD and Flux objects, filters by kind, namespace and search', async () => {
    stub({ [`GET ${BASE}`]: { body: list } })
    const { rerender } = renderWithProviders(<GitOpsView clusterId="c1" namespace="" canManage />)
    expect(await screen.findByText('guestbook')).toBeTruthy()
    expect(screen.getByText('Argo CD')).toBeTruthy()
    expect(screen.getByText('Flux')).toBeTruthy()
    expect(screen.getAllByText('podinfo').length).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByText('Degraded')).toHaveLength(2)
    fireEvent.change(screen.getByRole('textbox', { name: 'Search a name or repository' }), { target: { value: 'stefanprodan' } })
    expect(screen.queryByText('guestbook')).toBeNull()
    expect(screen.getByText('podinfo-broken')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Search a name or repository' }), { target: { value: '' } })
    // The namespace an object deploys into counts too.
    rerender(<GitOpsView clusterId="c1" namespace="gitops-guestbook" canManage />)
    expect(screen.getByText('guestbook')).toBeTruthy()
    expect(screen.queryByText('podinfo-broken')).toBeNull()
    rerender(<GitOpsView clusterId="c1" namespace="" canManage />)
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Kind' }))
    fireEvent.click(await screen.findByRole('option', { name: 'HelmRelease' }))
    expect(screen.getByText('podinfo-helm')).toBeTruthy()
    expect(screen.queryByText('guestbook')).toBeNull()
  })

  it('says when neither tool is installed, when kinds are unreadable, and a read error', async () => {
    stub({ [`GET ${BASE}`]: { body: { argocd: false, flux: false, rows: [], truncated: false, failed: [] } } })
    renderWithProviders(<GitOpsView clusterId="c1" namespace="" canManage />)
    expect(await screen.findByText(/Neither Argo CD nor Flux is installed/)).toBeTruthy()
    cleanup()
    stub({ [`GET ${BASE}`]: { body: { argocd: false, flux: true, rows: [], truncated: true, failed: [{ kind: 'HelmRelease', errorCode: 'forbidden' }] } } })
    renderWithProviders(<GitOpsView clusterId="c1" namespace="" canManage />)
    expect(await screen.findByText(/not readable with the cluster credential: HelmRelease/)).toBeTruthy()
    expect(screen.getByText(/Only the first 500 objects/)).toBeTruthy()
    expect(screen.getByText(/manages nothing yet/)).toBeTruthy()
    cleanup()
    stub({ [`GET ${BASE}`]: { status: 403, body: { error: 'forbidden' } } })
    renderWithProviders(<GitOpsView clusterId="c1" namespace="" canManage />)
    expect(await screen.findByText('The cluster credential may not read these resources.')).toBeTruthy()
  })

  it('opens an Application: source, resources, conditions and history, no action without k8s.manage', async () => {
    stub({
      [`GET ${BASE}`]: { body: list },
      [`GET ${BASE}/Application/argocd/guestbook`]: { body: buildDetail('Application', obj('Application', 'guestbook')) },
    })
    renderWithProviders(<GitOpsView clusterId="c1" namespace="" canManage={false} />)
    fireEvent.click(await screen.findByText('guestbook'))
    const drawer = await findDrawer()
    expect(await within(drawer).findByText('in-cluster / gitops-guestbook')).toBeTruthy()
    expect(within(drawer).getByText('On')).toBeTruthy()
    expect(within(drawer).queryByRole('button', { name: 'Sync' })).toBeNull()
    expect(within(drawer).getByRole('tab', { name: /Resources/ })).toBeTruthy()
    fireEvent.click(within(drawer).getByRole('tab', { name: /History/ }))
    expect(within(drawer).getAllByText('8088f4c').length).toBeGreaterThanOrEqual(1)
    fireEvent.click(within(drawer).getByRole('tab', { name: /Conditions/ }))
    expect(within(drawer).getByText('Nothing to show.')).toBeTruthy()
  })

  it('opens an AppProject with its repositories and destinations, and shows a failed object message', async () => {
    stub({
      [`GET ${BASE}`]: { body: list },
      [`GET ${BASE}/AppProject/argocd/team-a`]: { body: buildDetail('AppProject', obj('AppProject', 'team-a'), (lab as any).Application) },
      [`GET ${BASE}/Kustomization/flux-system/podinfo-broken`]: { status: 502, body: { error: 'unreachable' } },
    })
    renderWithProviders(<GitOpsView clusterId="c1" namespace="" canManage />)
    fireEvent.click(await screen.findByText('team-a'))
    let drawer = await findDrawer()
    expect(await within(drawer).findByRole('tab', { name: 'Source repositories (1)' })).toBeTruthy()
    fireEvent.click(within(drawer).getByRole('tab', { name: 'Destinations (1)' }))
    expect(within(drawer).getByText('in-cluster / gitops-*')).toBeTruthy()
    fireEvent.keyDown(drawer, { key: 'Escape' })
    await waitFor(() => expect(document.querySelector('.MuiDrawer-paper')).toBeNull())
    fireEvent.click(screen.getByText('podinfo-broken'))
    drawer = await findDrawer()
    expect(within(drawer).getByText(/kustomization path not found/)).toBeTruthy()
    expect(await within(drawer).findByText('The cluster could not be reached.')).toBeTruthy()
  })

  it('syncs a Flux object and follows the reconcile until the controller handled it', async () => {
    const requestedAt = '2026-11-29T20:00:00.000Z'
    let reads = 0
    const detail = () => {
      const k = obj('Kustomization', 'podinfo')
      if (reads++ > 1) k.status.lastHandledReconcileAt = requestedAt
      return { body: buildDetail('Kustomization', k) }
    }
    const fetchMock = stub({
      [`GET ${BASE}`]: { body: list },
      [`GET ${BASE}/Kustomization/flux-system/podinfo`]: detail,
      [`POST ${BASE}/Kustomization/flux-system/podinfo`]: { body: { requestedAt } },
    })
    renderWithProviders(<GitOpsView clusterId="c1" namespace="" canManage />)
    fireEvent.click(await screen.findByText('./kustomize', { exact: false }))
    const drawer = await findDrawer()
    fireEvent.click(await within(drawer).findByRole('button', { name: 'Sync' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/flux reconcile --with-source/)).toBeTruthy()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sync' }))
    expect(await within(dialog).findByText('Waiting for the controller…')).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(8_000) })
    await waitFor(() => expect(within(dialog).getByText('Sync done.')).toBeTruthy())
    expect(within(dialog).getByText('Synced')).toBeTruthy()
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!
    expect(JSON.parse(post[1]!.body as string)).toEqual({ action: 'sync' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
  })

  it('shows the refusal of an action', async () => {
    stub({
      [`GET ${BASE}`]: { body: list },
      [`GET ${BASE}/Application/argocd/guestbook`]: { body: buildDetail('Application', obj('Application', 'guestbook')) },
      [`POST ${BASE}/Application/argocd/guestbook`]: { status: 409, body: { error: 'conflict' } },
    })
    renderWithProviders(<GitOpsView clusterId="c1" namespace="" canManage />)
    fireEvent.click(await screen.findByText('guestbook'))
    const drawer = await findDrawer()
    fireEvent.click(await within(drawer).findByRole('button', { name: 'Suspend' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/prune and self-heal settings are kept/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Suspend' }))
    expect(await within(dialog).findByText('The object changed meanwhile. Refresh and try again.')).toBeTruthy()
  })
})

describe('gitopsUi helpers', () => {
  it('knows when the controller is done', () => {
    const app = buildDetail('Application', obj('Application', 'guestbook'))
    expect(followDone(app, 'sync', undefined)).toBe(true)
    expect(followDone({ ...app, row: { ...app.row, operating: true } }, 'sync', undefined)).toBe(false)
    expect(followDone({ ...app, row: { ...app.row, operating: true } }, 'suspend', undefined)).toBe(true)
    const k = buildDetail('Kustomization', obj('Kustomization', 'podinfo'))
    expect(followDone(k, 'suspend', undefined)).toBe(true)
    expect(followDone(k, 'resume', 'x')).toBe(false)
    expect(followDone({ ...k, lastHandledReconcileAt: 'x' }, 'resume', 'x')).toBe(true)
  })
  it('maps error codes and shortens sources', () => {
    expect(readErrorKey('weird')).toBe('unreachable')
    expect(readErrorKey('forbidden')).toBe('forbidden')
    expect(actionErrorKey('busy')).toBe('busy')
    expect(actionErrorKey(undefined)).toBe('unreachable')
    expect(shortSource('https://github.com/argoproj/argocd-example-apps.git')).toBe('github.com/argoproj/argocd-example-apps')
    expect(shortSource(undefined)).toBe('')
  })
})

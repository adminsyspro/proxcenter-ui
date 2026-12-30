import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import type { NamespaceState } from '@/lib/k8s/namespaces/spec'
import { NamespaceDialog } from './NamespaceDialog'
import { NamespacePanel } from './NamespacePanel'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const state = (over: Partial<NamespaceState> = {}): NamespaceState => ({
  name: 'shop', phase: 'Active', labels: { team: 'web' }, annotations: {}, reserved: { 'kubernetes.io/metadata.name': 'shop' },
  podSecurity: 'baseline', quota: { cpu: '4', memory: '8Gi', pods: null }, otherQuotas: [],
  contents: { pods: 12, podsRunning: 11, deployments: 3, statefulsets: 1, daemonsets: 0, services: 4, volumes: 2, truncated: false },
  helmReleases: [], gitops: null, protected: false, brick: null, ...over,
})

function stub(get: unknown = state(), write: { status: number; body: unknown } = { status: 200, body: {} }) {
  const f = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') return { ok: write.status < 400, status: write.status, json: async () => write.body }
    return { ok: true, status: 200, json: async () => get }
  })
  vi.stubGlobal('fetch', f)
  return f
}
const sent = (f: ReturnType<typeof stub>, method: string) => {
  const call = f.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === method)!
  return { url: call[0], body: JSON.parse(String((call[1] as RequestInit).body ?? 'null')) }
}

describe('NamespaceDialog', () => {
  it('creates a namespace with labels, a Pod Security level and a quota', async () => {
    const f = stub(undefined, { status: 201, body: { name: 'shop-prod', quotaError: null } })
    const onSaved = vi.fn()
    renderWithProviders(<NamespaceDialog clusterId='c1' onClose={vi.fn()} onSaved={onSaved} />)
    const create = screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement
    expect(create.disabled).toBe(true)
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Shop' } })
    expect(create.disabled).toBe(true)
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'shop-prod' } })
    fireEvent.click(within(screen.getByTestId('ns-labels')).getByRole('button', { name: 'Add' }))
    fireEvent.change(within(screen.getByTestId('ns-labels')).getByRole('textbox', { name: 'Key' }), { target: { value: 'team' } })
    fireEvent.change(within(screen.getByTestId('ns-labels')).getByRole('textbox', { name: 'Value' }), { target: { value: 'web' } })
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Pod security' }))
    fireEvent.click(await screen.findByRole('option', { name: /^Restricted/ }))
    fireEvent.click(screen.getByRole('checkbox'))
    const [coresIn, memoryIn] = within(screen.getByTestId('ns-quota')).getAllByRole('spinbutton') as HTMLInputElement[]
    expect(within(screen.getByTestId('ns-quota')).getAllByRole('spinbutton').map(i => (i as HTMLInputElement).value)).toEqual(['4', '8192', '50'])
    fireEvent.change(coresIn, { target: { value: '2' } })
    fireEvent.change(memoryIn, { target: { value: '4096' } })
    expect(create.disabled).toBe(false)
    fireEvent.click(create)
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith('shop-prod', null))
    expect(sent(f, 'POST')).toEqual({
      url: '/api/v1/k8s/clusters/c1/namespaces',
      body: { name: 'shop-prod', labels: { team: 'web' }, annotations: {}, podSecurity: 'restricted', quota: { cpu: '2', memory: '4096Mi', pods: 50 } },
    })
  })

  it('keeps Create off for a reserved key, and says a name is taken', async () => {
    stub(undefined, { status: 409, body: { error: 'conflict' } })
    renderWithProviders(<NamespaceDialog clusterId='c1' onClose={vi.fn()} onSaved={vi.fn()} />)
    const create = screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'shop' } })
    fireEvent.click(within(screen.getByTestId('ns-labels')).getByRole('button', { name: 'Add' }))
    fireEvent.change(within(screen.getByTestId('ns-labels')).getByRole('textbox', { name: 'Key' }), { target: { value: 'kubernetes.io/metadata.name' } })
    expect(screen.getByText('Written by Kubernetes or its tools: not editable')).toBeTruthy()
    expect(create.disabled).toBe(true)
    fireEvent.click(within(screen.getByTestId('ns-labels')).getByRole('button', { name: 'Remove' }))
    expect(create.disabled).toBe(false)
    fireEvent.click(create)
    expect(await screen.findByText('A namespace of that name already exists.')).toBeTruthy()
  })

  it('changes a namespace: all but its name, Kubernetes\' keys kept, quota taken off', async () => {
    const f = stub(undefined, { status: 200, body: { updated: true } })
    const onSaved = vi.fn()
    renderWithProviders(<NamespaceDialog clusterId='c1' initial={state()} onClose={vi.fn()} onSaved={onSaved} />)
    expect(screen.getByText('Edit namespace shop')).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull()
    expect(screen.getByText(/1 label or annotation of Kubernetes/)).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith('shop', null))
    expect(sent(f, 'PATCH')).toEqual({
      url: '/api/v1/k8s/clusters/c1/namespaces/shop',
      body: { labels: { team: 'web' }, annotations: {}, podSecurity: 'baseline', quota: null },
    })
  })
})

describe('NamespacePanel', () => {
  it('shows what the namespace holds, each count opening its view filtered on it', async () => {
    stub()
    const onOpenView = vi.fn()
    renderWithProviders(<NamespacePanel clusterId='c1' name='shop' canManage refreshKey={0} onOpenView={onOpenView} onChanged={vi.fn()} onDeleted={vi.fn()} />)
    expect(await screen.findByText('12 pods (11 running)')).toBeTruthy()
    expect(screen.queryByTestId('ns-content-daemonsets')).toBeNull()
    expect(screen.getByTestId('ns-content-volumes').textContent).toBe('2 volumes')
    fireEvent.click(screen.getByTestId('ns-content-deployments'))
    expect(onOpenView).toHaveBeenCalledWith('deployment', 'shop')
    expect(screen.getByTestId('ns-pod-security').textContent).toContain('Baseline')
  })

  it('offers no action without k8s.manage, and no delete for Kubernetes\' own namespaces', async () => {
    stub(state({ name: 'kube-system', protected: true }))
    const { rerender } = renderWithProviders(<NamespacePanel clusterId='c1' name='kube-system' canManage={false} refreshKey={0} onChanged={vi.fn()} onDeleted={vi.fn()} />)
    await screen.findByTestId('namespace-panel')
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    rerender(<NamespacePanel clusterId='c1' name='kube-system' canManage refreshKey={0} onChanged={vi.fn()} onDeleted={vi.fn()} />)
    expect((screen.getByRole('button', { name: 'Delete' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('deletes once the name is typed again, after saying what goes and what manages it', async () => {
    const f = stub(state({ helmReleases: ['web'], gitops: 'argocd' }), { status: 200, body: { deleted: true } })
    const onDeleted = vi.fn()
    renderWithProviders(<NamespacePanel clusterId='c1' name='shop' canManage refreshKey={0} onChanged={vi.fn()} onDeleted={onDeleted} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByTestId('ns-delete-contents').textContent).toBe('Everything in it is deleted: 12 pods, 3 deployments, 1 statefulset, 4 services, 2 volumes.')
    expect(within(dialog).getByText('Helm releases: web.')).toBeTruthy()
    expect(within(dialog).getByText(/Argo CD/)).toBeTruthy()
    const confirm = within(dialog).getByRole('button', { name: 'Delete' }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'shop' } })
    fireEvent.click(confirm)
    await waitFor(() => expect(onDeleted).toHaveBeenCalled())
    expect(sent(f, 'DELETE').url).toBe('/api/v1/k8s/clusters/c1/namespaces/shop')
  })

  it('says so when the namespace cannot be read, and reads it again on Retry', async () => {
    let answer: { ok: boolean; status: number; json: () => Promise<unknown> } = { ok: false, status: 502, json: async () => ({ error: 'unreachable' }) }
    vi.stubGlobal('fetch', vi.fn(async () => answer))
    renderWithProviders(<NamespacePanel clusterId='c1' name='shop' canManage refreshKey={0} onChanged={vi.fn()} onDeleted={vi.fn()} />)
    expect((await screen.findByTestId('namespace-panel-error')).textContent).toContain('The namespace could not be read.')
    answer = { ok: true, status: 200, json: async () => state() }
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByTestId('namespace-panel')).toBeTruthy()
  })

  it('starts the sliders from the quota in force, rounded up to whole cores and MiB', () => {
    stub()
    renderWithProviders(<NamespaceDialog clusterId='c1' initial={state({ quota: { cpu: '500m', memory: '1Gi', pods: 30 } })} onClose={vi.fn()} onSaved={vi.fn()} />)
    expect(within(screen.getByTestId('ns-quota')).getAllByRole('spinbutton').map(i => (i as HTMLInputElement).value)).toEqual(['1', '1024', '30'])
  })
})

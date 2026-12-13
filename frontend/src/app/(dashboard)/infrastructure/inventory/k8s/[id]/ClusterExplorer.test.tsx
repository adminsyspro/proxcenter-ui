import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import type { ResourceListItem } from '@/lib/k8s/types'

const rbac = vi.hoisted(() => ({ clusterWide: true }))
vi.mock('@/contexts/RBACContext', () => ({
  useRBAC: () => ({ loading: false, hasPermission: () => rbac.clusterWide, hasPermissionOn: () => rbac.clusterWide }),
}))
vi.mock('@/contexts/LicenseContext', () => ({ useLicense: () => ({ hasFeature: () => true }), Features: { KUBERNETES: 'kubernetes' } }))
const mocked = vi.hoisted(() => ({
  resource: { items: [] as unknown[], status: 'ok', errorMessage: undefined as string | undefined },
  worker: null as unknown,
  refresh: () => {},
  // The last `enabled` each whole-cluster hook got.
  enabled: { integrations: undefined as boolean | undefined, workers: undefined as boolean | undefined },
}))
vi.mock('@/lib/k8s/useK8sResource', () => ({
  useK8sResource: () => ({ ...mocked.resource, truncated: false, refresh: mocked.refresh }),
}))
vi.mock('./useIntegrations', () => ({
  useIntegrations: (_id: string, _tick?: number, enabled?: boolean) => { mocked.enabled.integrations = enabled; return {} },
}))
vi.mock('./ClusterOverview', () => ({ ClusterOverview: () => <div>overview</div> }))
vi.mock('./K8sTopologyView', () => ({ K8sTopologyView: () => null }))
vi.mock('./traffic/TrafficView', () => ({ TrafficView: () => null }))
vi.mock('./podAccess/PodTerminalDialog', () => ({ PodTerminalDialog: () => null }))
vi.mock('./podAccess/PodFilesDialog', () => ({ PodFilesDialog: () => null }))
vi.mock('./applications/ApplicationsView', () => ({ ApplicationsView: () => null }))
vi.mock('./WorkerChange', () => ({
  AddWorkersDialog: () => null, RemoveWorkerDialog: () => null, WorkerChangeBanner: () => null,
  useWorkerChange: (_id: string, _settled?: () => void, enabled?: boolean) => {
    mocked.enabled.workers = enabled
    return { state: mocked.worker, start: () => {}, pending: [], csiCommands: null, dismissCsiCommands: () => {} }
  },
}))
vi.mock('./ResourceDrawer', () => ({
  ResourceDrawer: ({ item, kind, onOpenAccess }: { item: ResourceListItem | null; kind: { apiKind: string } | null; onOpenAccess?: (key: string) => void }) =>
    (item ? (
      <div>
        drawer {kind?.apiKind} {item.namespace}/{item.name}
        {onOpenAccess && <button onClick={() => onOpenAccess('sa:ci/deployer')}>open rights</button>}
      </div>
    ) : null),
}))
vi.mock('./backups/BackupsView', () => ({ BACKUPS_ICON: 'ri-file-copy-line', BackupsView: () => <div>backups view</div> }))
vi.mock('./access/AccessView', () => ({
  ACCESS_ICON: 'ri-user-search-line',
  AccessView: ({ initialSubject }: { initialSubject?: string }) => <div>access view {initialSubject ?? 'none'}</div>,
}))

import { ClusterExplorer } from './ClusterExplorer'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  rbac.clusterWide = true
  mocked.resource = { items: [], status: 'ok', errorMessage: undefined }
  mocked.worker = null
  mocked.refresh = () => {}
})

const pod: ResourceListItem = { kind: 'pod', name: 'web-1', namespace: 'shop', uid: 'u1', createdAt: '', summary: { phase: 'Running' } }

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })))
}

describe('ClusterExplorer deep-links from the tree', () => {
  it('opens the pod picked in the tree in its side panel, over the pod list', async () => {
    stubFetch()
    renderWithProviders(<ClusterExplorer clusterId="c1" initialView="pod" initialItem={pod} />)
    expect(await screen.findByText('drawer pod shop/web-1')).toBeTruthy()
  })

  it('opens the list alone when the tree picked a kind, not an item', async () => {
    stubFetch()
    renderWithProviders(<ClusterExplorer clusterId="c1" initialView="pod" />)
    await screen.findAllByText(/Pods/)
    expect(screen.queryByText(/^drawer/)).toBeNull()
  })

  it('opens the next pod picked in the tree, and the same one again once closed', async () => {
    stubFetch()
    const other = { ...pod, name: 'web-2', uid: 'u2' }
    const { rerender } = renderWithProviders(<ClusterExplorer clusterId="c1" initialView="pod" initialItem={pod} />)
    await screen.findByText('drawer pod shop/web-1')
    rerender(<ClusterExplorer clusterId="c1" initialView="pod" initialItem={other} />)
    expect(await screen.findByText('drawer pod shop/web-2')).toBeTruthy()
    // A fresh pick of the first pod (the tree hands a new object per click) opens it again.
    rerender(<ClusterExplorer clusterId="c1" initialView="pod" initialItem={{ ...pod }} />)
    expect(await screen.findByText('drawer pod shop/web-1')).toBeTruthy()
  })
})

describe('ClusterExplorer access view', () => {
  it('opens the rights of a binding subject from its drawer, and the menu opens the view without a subject', async () => {
    stubFetch()
    const binding: ResourceListItem = { kind: 'rolebinding', name: 'deployer-edit', namespace: 'ci', uid: 'b1', createdAt: '', summary: {} }
    renderWithProviders(<ClusterExplorer clusterId="c1" initialView="rolebinding" initialItem={binding} />)
    fireEvent.click(await screen.findByRole('button', { name: 'open rights' }))
    expect(await screen.findByText('access view sa:ci/deployer')).toBeTruthy()
    fireEvent.click(screen.getAllByText('Overview')[0])
    fireEvent.click(screen.getAllByText('Permissions')[0])
    expect(await screen.findByText('access view none')).toBeTruthy()
  })
})

describe('ClusterExplorer while the Kubernetes API does not answer', () => {
  const node: ResourceListItem = { kind: 'node', name: 'ui-k3s-cp-1', namespace: '', uid: 'n1', createdAt: '', summary: { ready: 'True' } }

  it('says the API restarts with the node being upgraded, keeps the table and reads again on each upgrade poll', () => {
    stubFetch()
    const refresh = vi.fn()
    mocked.refresh = refresh
    mocked.resource = { items: [node], status: 'error', errorMessage: undefined }
    mocked.worker = { status: 'scaling', phase: 'upgrade', progress: 20, error: null, layout: null, upgrade: { current: 'ui-k3s-cp-1', nodes: [], lines: [] } }
    renderWithProviders(<ClusterExplorer clusterId="c1" initialView="node" />)
    expect(screen.getByTestId('api-restarting').textContent).toContain('restarting with ui-k3s-cp-1')
    expect(screen.queryByText(/Cluster unreachable/)).toBeNull()
    expect(screen.getByText('ui-k3s-cp-1')).toBeTruthy()
    expect(refresh).toHaveBeenCalled()
  })

  it('says the cluster is unreachable outside an upgrade, in words and without a raw code', () => {
    stubFetch()
    mocked.resource = { items: [node], status: 'error', errorMessage: undefined }
    renderWithProviders(<ClusterExplorer clusterId="c1" initialView="node" />)
    expect(screen.getByRole('alert').textContent).toBe('Cluster unreachable.')
    expect(screen.queryByTestId('api-restarting')).toBeNull()
  })
})

describe('ClusterExplorer for a project member', () => {
  const access = { all: false, view: ['web-prod'], manage: ['web-prod'], exec: [], namespaceProjects: ['p1'], asSelf: { console: false, helmWrite: [] } }
  const projects = [{ id: 'p1', name: 'web', description: null, quota: null, namespaces: ['web-prod'], members: null, createdAt: '' }]

  it('opens on its projects, offers its namespaces, Helm and the namespaced kinds, nothing of the whole cluster', async () => {
    rbac.clusterWide = false
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true, status: 200,
      json: async () => (String(url).endsWith('/projects') ? { projects, access } : {}),
    })))
    renderWithProviders(<ClusterExplorer clusterId="c1" />)
    expect(await screen.findByTestId('project-web')).toBeTruthy()
    expect(screen.getAllByText('Projects').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Helm').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Pods').length).toBeGreaterThan(0)
    expect(screen.queryByText('Overview')).toBeNull()
    expect(screen.queryByText('Nodes')).toBeNull()
    expect(screen.queryByText('Topology')).toBeNull()
    expect(screen.queryByText('Backups')).toBeNull()
    // No kubectl console while the cluster does not let it act as itself.
    expect(screen.queryByRole('button', { name: 'kubectl console' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Import YAML' })).toBeTruthy()
    // Nor the routes of the whole cluster: its workers and integrations are not read.
    expect(mocked.enabled).toEqual({ integrations: false, workers: false })
  })

  it('offers the kubectl console when the cluster lets it act as itself', async () => {
    rbac.clusterWide = false
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true, status: 200,
      json: async () => (String(url).endsWith('/projects') ? { projects, access: { ...access, asSelf: { console: true, helmWrite: ['web-prod'] } } } : {}),
    })))
    renderWithProviders(<ClusterExplorer clusterId="c1" />)
    expect(await screen.findByRole('button', { name: 'kubectl console' })).toBeTruthy()
  })

  it('opens the backups of the cluster from the menu, for whoever sees the whole cluster', async () => {
    stubFetch()
    renderWithProviders(<ClusterExplorer clusterId="c1" />)
    fireEvent.click(screen.getByText('Backups'))
    expect(await screen.findByText('backups view')).toBeTruthy()
  })

  it('reads the workers and integrations with a right on the whole cluster', () => {
    rbac.clusterWide = true
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })))
    renderWithProviders(<ClusterExplorer clusterId="c1" initialView="node" />)
    expect(mocked.enabled).toEqual({ integrations: true, workers: true })
  })
})

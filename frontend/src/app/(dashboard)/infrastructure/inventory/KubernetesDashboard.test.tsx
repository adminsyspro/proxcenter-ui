import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'

const rbac = vi.hoisted(() => {
  const state = { clusterWide: true }
  // Stable functions, as the real context memoizes them.
  const value = {
    hasPermission: (p: string) => p === 'k8s.manage' || p === 'k8s.view',
    hasPermissionOn: (p: string) => state.clusterWide && (p === 'k8s.manage' || p === 'k8s.view'),
  }
  return Object.assign(state, { value })
})
vi.mock('@/contexts/RBACContext', () => ({ useRBAC: () => rbac.value }))
vi.mock('@/contexts/LicenseContext', () => ({ useLicense: () => ({ hasFeature: () => true }), Features: { KUBERNETES: 'kubernetes' } }))
vi.mock('@/components/k8s/KubernetesDeployWizard', () => ({ default: () => null }))
vi.mock('./k8s/ImportClusterDialog', () => ({ default: () => null }))
vi.mock('./k8s/ClusterCard', async importOriginal => ({
  ...(await importOriginal<typeof import('./k8s/ClusterCard')>()),
  default: ({ cluster, problems, onDelete }: { cluster: { name: string }; problems?: { critical: number; warning: number } | null; onDelete?: () => void }) => (
    <>
      <div>card {cluster.name}{problems ? ` problems ${problems.critical}/${problems.warning}` : ''}</div>
      {onDelete && <button onClick={onDelete}>remove {cluster.name}</button>}
    </>
  ),
}))
vi.mock('./k8s/registries/RegistriesPanel', () => ({
  default: (p: { registries: unknown[] | null; clusters: unknown[]; addOpen: boolean }) => (
    <div>panel {p.registries?.length} registries, {p.clusters.length} clusters, add {String(p.addOpen)}</div>
  ),
}))

import KubernetesDashboard from './KubernetesDashboard'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  rbac.clusterWide = true
})

function stub() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const answers: Record<string, unknown> = {
      '/api/v1/k8s/clusters': { clusters: [{ id: 'c1', name: 'lab-k3s', healthState: 'healthy', lastHealthAt: new Date().toISOString() }] },
      '/api/v1/k8s/registries': { registries: [{ id: 'g1' }, { id: 'g2' }] },
      '/api/v1/connections': { data: [] },
      '/api/v1/k8s/fleet/problems': { problems: [
        { clusterId: 'c1', clusterName: 'lab-k3s', key: 'deployment/shop/web', kind: 'deployment', namespace: 'shop', name: 'web', reason: 'workloadDown', reasons: ['workloadDown'], detail: '0/3', severity: 'critical', pods: 0, firstSeen: new Date().toISOString(), lastSeen: new Date().toISOString(), alerted: true },
      ] },
      '/api/v1/k8s/fleet/summary': { clusters: [{ clusterId: 'c1', clusterName: 'lab-k3s', critical: 1, warning: 0, sweptAt: new Date().toISOString(), ok: true, truncated: [] }] },
    }
    const body = answers[url] ?? {}
    return { ok: true, status: 200, json: async () => body }
  }))
}

/** The page opens on its overview: the cluster cards are one tab away. */
async function openClusters() {
  fireEvent.click(await screen.findByRole('tab', { name: 'Clusters (1)' }))
  return screen.findByText(/^card lab-k3s/)
}

describe('KubernetesDashboard tabs', () => {
  it('opens on the overview, first of the tabs, whose figures lead to the clusters and the problems', async () => {
    stub()
    renderWithProviders(<KubernetesDashboard />)
    const tabs = await screen.findAllByRole('tab')
    expect(tabs[0].textContent).toBe('Overview')
    expect(tabs[0].getAttribute('aria-selected')).toBe('true')
    await waitFor(() => expect(screen.getByRole('button', { name: /^Problems/ }).textContent).toMatch(/1 critical/))
    expect(screen.queryByText('card lab-k3s')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Clusters/ }))
    expect(await screen.findByText(/^card lab-k3s/)).toBeTruthy()
  })

  it('gives each tab its icon', async () => {
    stub()
    renderWithProviders(<KubernetesDashboard />)
    await screen.findByRole('tab', { name: 'Registries (2)' })
    const icon = (name: RegExp) => {
      const tab = screen.getByRole('tab', { name })
      return tab.querySelector('img')?.getAttribute('src') ?? [...tab.querySelector('i')?.classList ?? []].find(c => c.startsWith('ri-'))
    }
    expect(icon(/^Overview/)).toBe('ri-dashboard-3-line')
    expect(icon(/^Clusters/)).toBe('/images/kubernetes-logo.svg')
    expect(icon(/^Problems/)).toBe('ri-error-warning-line')
    expect(icon(/^Registries/)).toBe('ri-archive-stack-line')
  })

  it('counts clusters and registries on their tabs and opens the registries with their add button', async () => {
    stub()
    renderWithProviders(<KubernetesDashboard />)
    expect(await openClusters()).toBeTruthy()
    await screen.findByRole('tab', { name: 'Registries (2)' })
    expect(screen.getByRole('tab', { name: 'Clusters (1)' })).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Registries (2)' }))
    expect(screen.getByText('panel 2 registries, 1 clusters, add false')).toBeTruthy()
    expect(screen.queryByText(/^card lab-k3s/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add registry' }))
    await waitFor(() => expect(screen.getByText('panel 2 registries, 1 clusters, add true')).toBeTruthy())
  })

  it('lays a faded Kubernetes logo behind the cluster list, out of reach of the pointer and of screen readers', async () => {
    stub()
    const { container } = renderWithProviders(<KubernetesDashboard />)
    await openClusters()
    const logo = container.querySelector<HTMLImageElement>('img[data-backdrop]')
    expect(logo?.getAttribute('src')).toBe('/images/kubernetes-logo.svg')
    expect(logo?.getAttribute('alt')).toBe('')
    expect(getComputedStyle(logo!).pointerEvents).toBe('none')
    expect(Number(getComputedStyle(logo!).opacity)).toBeLessThan(0.2)
  })

  it('lays a faded registry icon behind the registries, and no Kubernetes logo there', async () => {
    stub()
    const { container } = renderWithProviders(<KubernetesDashboard />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Registries (2)' }))
    const icon = container.querySelector<HTMLElement>('[data-backdrop]')
    expect(icon?.tagName).toBe('I')
    expect(icon?.className).toContain('ri-archive-stack-fill')
    expect(icon?.getAttribute('aria-hidden')).toBe('true')
    expect(getComputedStyle(icon!).pointerEvents).toBe('none')
    expect(container.querySelector('img[data-backdrop]')).toBeNull()
  })

  it('counts the problems of the fleet on their tab and on each card, and opens one in its cluster', async () => {
    stub()
    const onClusterClick = vi.fn()
    renderWithProviders(<KubernetesDashboard onClusterClick={onClusterClick} />)
    await openClusters()
    expect(await screen.findByText('card lab-k3s problems 1/0')).toBeTruthy()
    fireEvent.click(await screen.findByRole('tab', { name: 'Problems (1)' }))
    fireEvent.click(await screen.findByRole('button', { name: /^web, lab-k3s/ }))
    expect(onClusterClick).toHaveBeenCalledWith({
      type: 'kubernetes-cluster', id: 'c1', view: 'deployment',
      item: { kind: 'deployment', name: 'web', namespace: 'shop', uid: '', createdAt: '', summary: {} },
    })
  })
})

describe('KubernetesDashboard for a project member', () => {
  it('counts the pods it sees but never reads the nodes usage of the whole cluster', async () => {
    rbac.clusterWide = false
    stub()
    renderWithProviders(<KubernetesDashboard />)
    expect(await openClusters()).toBeTruthy()
    const urls = () => (fetch as unknown as { mock: { calls: [string][] } }).mock.calls.map(c => String(c[0]))
    await waitFor(() => expect(urls()).toContain('/api/v1/k8s/clusters/c1/resources?kind=pod'))
    expect(urls().some(u => u.endsWith('/metrics'))).toBe(false)
    // Nor the tenant's registries, which serve the pull secrets of a whole cluster.
    expect(screen.queryByRole('tab', { name: /Registries/ })).toBeNull()
    expect(urls()).not.toContain('/api/v1/k8s/registries')
  })

  it('reads the nodes usage with a right on the whole cluster', async () => {
    stub()
    renderWithProviders(<KubernetesDashboard />)
    await openClusters()
    await waitFor(() => expect((fetch as unknown as { mock: { calls: [string][] } }).mock.calls.map(c => String(c[0]))).toContain('/api/v1/k8s/clusters/c1/metrics'))
  })
})

describe('KubernetesDashboard and the K8S node quota', () => {
  function stubQuota(quota: unknown) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const answers: Record<string, unknown> = {
        '/api/v1/k8s/clusters': { clusters: [{ id: 'c1', name: 'lab-k3s', healthState: 'healthy', lastHealthAt: new Date().toISOString() }] },
        '/api/v1/k8s/node-quota': quota,
      }
      return { ok: true, status: 200, json: async () => answers[url] ?? {} }
    }))
  }
  it('shows the usage banner from 80 % of the nodes licensed', async () => {
    stubQuota({ licensed: 10, used: 9 })
    renderWithProviders(<KubernetesDashboard />)
    expect(await screen.findByText(/9 of 10 Kubernetes nodes licensed are in use\./)).toBeTruthy()
  })
  it('shows no banner below 80 %', async () => {
    stubQuota({ licensed: 10, used: 3 })
    renderWithProviders(<KubernetesDashboard />)
    await screen.findAllByRole('tab')
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([u]) => u === '/api/v1/k8s/node-quota')).toBe(true))
    expect(screen.queryByText(/Kubernetes nodes licensed/)).toBeNull()
  })
  it('a tenant gets the full licence banner without any figure', async () => {
    stubQuota({ full: true })
    renderWithProviders(<KubernetesDashboard />)
    expect(await screen.findByText(/The Kubernetes node license is full/)).toBeTruthy()
  })
})

describe('KubernetesDashboard cluster removal', () => {
  it('keeps the dialog on what was left behind once the removed cluster has left the list', async () => {
    let removed = false
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        removed = true
        return { ok: true, status: 200, json: async () => ({ ok: true, leftovers: { items: ['relay_bindings'], commands: [], clusterCommands: ['kubectl delete x'] } }) }
      }
      const body = url === '/api/v1/k8s/clusters'
        ? { clusters: removed ? [] : [{ id: 'c1', name: 'lab-k3s', healthState: 'healthy', lastHealthAt: new Date().toISOString() }] }
        : {}
      return { ok: true, status: 200, json: async () => body }
    }))
    renderWithProviders(<KubernetesDashboard />)
    await openClusters()
    fireEvent.click(screen.getByRole('button', { name: 'remove lab-k3s' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
    expect(await screen.findByText('kubectl delete x')).toBeTruthy()
    // The list was read again without the cluster, and the dialog is still there.
    await waitFor(() => expect(screen.queryByText(/^card lab-k3s/)).toBeNull())
    expect(screen.getByText('kubectl delete x')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByText('kubectl delete x')).toBeNull())
  })
})

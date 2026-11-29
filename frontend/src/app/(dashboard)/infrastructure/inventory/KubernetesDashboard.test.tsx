import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'

vi.mock('@/contexts/RBACContext', () => ({ useRBAC: () => ({ hasPermission: (p: string) => p === 'k8s.manage' || p === 'k8s.view' }) }))
vi.mock('@/contexts/LicenseContext', () => ({ useLicense: () => ({ hasFeature: () => true }), Features: { KUBERNETES: 'kubernetes' } }))
vi.mock('@/components/k8s/KubernetesDeployWizard', () => ({ default: () => null }))
vi.mock('./k8s/ImportClusterDialog', () => ({ default: () => null }))
vi.mock('./k8s/K8sSummaryPanel', () => ({ default: () => <div>summary</div> }))
vi.mock('./k8s/ClusterCard', async importOriginal => ({
  ...(await importOriginal<typeof import('./k8s/ClusterCard')>()),
  default: ({ cluster }: { cluster: { name: string } }) => <div>card {cluster.name}</div>,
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
})

function stub() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const answers: Record<string, unknown> = {
      '/api/v1/k8s/clusters': { clusters: [{ id: 'c1', name: 'lab-k3s', healthState: 'healthy', lastHealthAt: new Date().toISOString() }] },
      '/api/v1/k8s/registries': { registries: [{ id: 'g1' }, { id: 'g2' }] },
      '/api/v1/connections': { data: [] },
    }
    const body = answers[url] ?? {}
    return { ok: true, status: 200, json: async () => body }
  }))
}

describe('KubernetesDashboard tabs', () => {
  it('counts clusters and registries on their tabs and opens the registries with their add button', async () => {
    stub()
    renderWithProviders(<KubernetesDashboard />)
    expect(await screen.findByText('card lab-k3s')).toBeTruthy()
    await screen.findByRole('tab', { name: 'Registries (2)' })
    expect(screen.getByRole('tab', { name: 'Clusters (1)' })).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Registries (2)' }))
    expect(screen.getByText('panel 2 registries, 1 clusters, add false')).toBeTruthy()
    expect(screen.queryByText('card lab-k3s')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add registry' }))
    await waitFor(() => expect(screen.getByText('panel 2 registries, 1 clusters, add true')).toBeTruthy())
  })
})

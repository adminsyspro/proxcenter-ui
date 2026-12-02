import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import type { ResourceListItem } from '@/lib/k8s/types'

vi.mock('@/contexts/RBACContext', () => ({ useRBAC: () => ({ hasPermission: () => true }) }))
vi.mock('@/contexts/LicenseContext', () => ({ useLicense: () => ({ hasFeature: () => true }), Features: { KUBERNETES: 'kubernetes' } }))
vi.mock('@/lib/k8s/useK8sResource', () => ({
  useK8sResource: () => ({ items: [], status: 'ok', errorCode: undefined, errorMessage: undefined, truncated: false, refresh: () => {} }),
}))
vi.mock('./useIntegrations', () => ({ useIntegrations: () => ({}) }))
vi.mock('./ClusterOverview', () => ({ ClusterOverview: () => <div>overview</div> }))
vi.mock('./K8sTopologyView', () => ({ K8sTopologyView: () => null }))
vi.mock('./traffic/TrafficView', () => ({ TrafficView: () => null }))
vi.mock('./podAccess/PodTerminalDialog', () => ({ PodTerminalDialog: () => null }))
vi.mock('./podAccess/PodFilesDialog', () => ({ PodFilesDialog: () => null }))
vi.mock('./applications/ApplicationsView', () => ({ ApplicationsView: () => null }))
vi.mock('./WorkerChange', () => ({
  AddWorkersDialog: () => null, RemoveWorkerDialog: () => null, WorkerChangeBanner: () => null,
  useWorkerChange: () => ({ state: null, start: () => {} }),
}))
vi.mock('./ResourceDrawer', () => ({
  ResourceDrawer: ({ item, kind }: { item: ResourceListItem | null; kind: { apiKind: string } | null }) =>
    (item ? <div>drawer {kind?.apiKind} {item.namespace}/{item.name}</div> : null),
}))

import { ClusterExplorer } from './ClusterExplorer'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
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

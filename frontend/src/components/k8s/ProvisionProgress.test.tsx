import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))

import ProvisionProgress from './ProvisionProgress'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('ProvisionProgress and the bricks', () => {
  it('says how the bricks ticked in the wizard started once the cluster is registered', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/register')) return { ok: true, status: 201, json: async () => ({ clusterId: 'c9', bricks: { started: ['metallb'], failed: ['csi'] } }) }
      if (url.includes('/logs')) return { ok: true, status: 200, json: async () => ({ logs: [] }) }
      if (url.includes('/provision/run-1')) return { ok: true, status: 200, json: async () => ({ run: { id: 'run-1', status: 'completed', phase: 'ready', progress: 100, distro: 'k3s' }, outputs: { nodes: [{ name: 'cp', vmid: 1 }] } }) }
      return { ok: true, status: 200, json: async () => ({ health: { state: 'healthy', nodesReady: 1, nodesTotal: 1 }, cluster: { healthState: 'healthy' } }) }
    }))
    renderWithProviders(<ProvisionProgress runId="run-1" clusterName="lab" connectionId="k" />)
    expect(await screen.findByText('Bricks: 1 started, 1 to retry from the Infrastructure card.')).toBeTruthy()
  })

  it('aligns the CSI driver with every node once they have all joined', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url.endsWith('/register')) return { ok: true, status: 201, json: async () => ({ clusterId: 'c9', bricks: { started: ['csi'], failed: [] } }) }
      if (url.includes('/logs')) return { ok: true, status: 200, json: async () => ({ logs: [] }) }
      if (url.includes('/infra/sync')) return { ok: true, status: 200, json: async () => ({}) }
      if (url.includes('/provision/run-1')) return { ok: true, status: 200, json: async () => ({ run: { id: 'run-1', status: 'completed', phase: 'ready', progress: 100, distro: 'k3s' }, outputs: { nodes: [{ name: 'cp-1', vmid: 1 }, { name: 'cp-2', vmid: 2 }] } }) }
      return { ok: true, status: 200, json: async () => ({ health: { state: 'healthy', nodesReady: 2, nodesTotal: 2 }, cluster: { healthState: 'healthy' } }) }
    }))
    renderWithProviders(<ProvisionProgress runId="run-1" clusterName="lab" connectionId="k" />)
    await vi.waitFor(() => expect(calls).toContain('POST /api/v1/k8s/clusters/c9/infra/sync'), { timeout: 5000 })
  })

  it('says why the registration was refused when the K8S node quota is reached', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/register')) return { ok: false, status: 403, json: async () => ({ error: 'K8S_NODE_QUOTA', licensed: 10, used: 9, requested: 3 }) }
      if (url.includes('/logs')) return { ok: true, status: 200, json: async () => ({ logs: [] }) }
      return { ok: true, status: 200, json: async () => ({ run: { id: 'run-1', status: 'completed', phase: 'ready', progress: 100, distro: 'k3s' }, outputs: { nodes: [] } }) }
    }))
    renderWithProviders(<ProvisionProgress runId="run-1" clusterName="lab" connectionId="k" />)
    expect(await screen.findByText(/^Refused: 3 more Kubernetes nodes would bring the installation to 12 for 10 licensed/)).toBeTruthy()
  })
})

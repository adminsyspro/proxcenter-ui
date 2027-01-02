import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent } from '@testing-library/react'

import { renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import { server, http, HttpResponse } from '@/__tests__/setup/msw-server'

vi.mock('@/contexts/RBACContext', () => ({
  useRBAC: () => ({ hasPermission: () => true, isAdmin: true, permissions: [] }),
}))
vi.mock('./ClusterSdnZonesPanel', () => ({ default: () => <div>zones panel</div> }))
vi.mock('./ClusterSdnVNetsPanel', () => ({ default: () => null }))
vi.mock('./ClusterSdnOptionsPanel', () => ({ default: () => null }))
vi.mock('./ClusterSdnIpamPanel', () => ({ default: () => null }))
vi.mock('./ClusterSdnVNetFirewallPanel', () => ({ default: () => null }))
vi.mock('./ClusterSdnFabricsPanel', () => ({ default: () => null }))

import ClusterSdnTab from './ClusterSdnTab'

const CONN_ID = 'conn-1'
const UPID = 'UPID:pve1:0001:0002:0003:reloadnetworkall::root@pam:'

function zoneNode(node: string, status: 'ok' | 'pending' | 'error') {
  const zoneStatus = status === 'ok' ? 'available' : status
  return { node, status, zones: [{ zone: 'zvx', status: zoneStatus }] }
}

function statusBody(nodes: ReturnType<typeof zoneNode>[], configPending = false) {
  return {
    data: {
      version: { release: '9.3.1' },
      pveMajor: 9,
      pending: configPending || nodes.some(n => n.status !== 'ok'),
      configPending,
      nodes,
      ipamBackends: ['pve'],
    },
  }
}

describe('ClusterSdnTab', () => {
  afterEach(cleanup)

  it('names the nodes that missed the last apply and enables Apply although nothing is staged', async () => {
    server.use(
      http.get(`*/api/v1/connections/${CONN_ID}/sdn/status`, () =>
        HttpResponse.json(statusBody([zoneNode('pve1', 'ok'), zoneNode('pve2', 'pending'), zoneNode('pve3', 'pending')])),
      ),
    )

    renderWithProviders(<ClusterSdnTab connId={CONN_ID} />)

    expect(await screen.findByText(/SDN configuration not applied on pve2, pve3/)).toBeInTheDocument()
    expect(screen.queryByText(/Unapplied SDN changes exist/)).toBeNull()
    expect(screen.getByRole('button', { name: /Apply/ })).toBeEnabled()
  })

  it('shows a node in error with the interfaces hint', async () => {
    server.use(
      http.get(`*/api/v1/connections/${CONN_ID}/sdn/status`, () =>
        HttpResponse.json(statusBody([zoneNode('pve1', 'error')], true)),
      ),
    )

    renderWithProviders(<ClusterSdnTab connId={CONN_ID} />)

    expect(await screen.findByText(/SDN configuration in error on pve1/)).toBeInTheDocument()
    expect(screen.getByText(/Unapplied SDN changes exist/)).toBeInTheDocument()
  })

  it('keeps Apply disabled when every node is up to date', async () => {
    server.use(
      http.get(`*/api/v1/connections/${CONN_ID}/sdn/status`, () =>
        HttpResponse.json(statusBody([zoneNode('pve1', 'ok')])),
      ),
    )

    renderWithProviders(<ClusterSdnTab connId={CONN_ID} />)

    await screen.findByText('zones panel')
    await waitFor(() => expect(screen.getByRole('button', { name: /Apply/ })).toBeDisabled())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each(['OK', 'WARNINGS: 1'])('applies, then reports the result node by node once Proxmox has published it (task ending on %s)', async (exitstatus) => {
    let applied = false
    server.use(
      http.get(`*/api/v1/connections/${CONN_ID}/sdn/status`, () =>
        HttpResponse.json(applied
          ? statusBody([zoneNode('pve1', 'ok'), zoneNode('pve2', 'ok')])
          : statusBody([zoneNode('pve1', 'ok'), zoneNode('pve2', 'pending')])),
      ),
      http.post(`*/api/v1/connections/${CONN_ID}/sdn/apply`, () => {
        applied = true
        return HttpResponse.json({ data: { upid: UPID } })
      }),
      http.get('*/api/v1/tasks/:conn/:node/:upid', () => HttpResponse.json({ status: 'stopped', exitstatus })),
    )

    renderWithProviders(<ClusterSdnTab connId={CONN_ID} />)

    const apply = await screen.findByRole('button', { name: /Apply/ })
    await waitFor(() => expect(apply).toBeEnabled())
    fireEvent.click(apply)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getAllByRole('button', { name: 'Apply' }).at(-1)!)

    expect(await screen.findByText('SDN configuration applied on every node (2)', {}, { timeout: 25_000 })).toBeInTheDocument()
  }, 40_000)

  it('shows the apply progress node by node: reloads launched, then nodes confirmed', async () => {
    let applied = false
    let taskReads = 0
    let statusReads = 0
    const log = (nodes: string[]) => nodes.map((n, i) => ({ n: i + 1, t: `${n}: reloading network config` }))
    server.use(
      http.get(`*/api/v1/connections/${CONN_ID}/sdn/status`, () => {
        if (applied) statusReads++
        const nodes = !applied || statusReads < 4
          ? [zoneNode('pve1', 'pending'), zoneNode('pve2', 'pending')]
          : statusReads < 5
            ? [zoneNode('pve1', 'ok'), zoneNode('pve2', 'pending')]
            : [zoneNode('pve1', 'ok'), zoneNode('pve2', 'ok')]
        return HttpResponse.json(statusBody(nodes))
      }),
      http.post(`*/api/v1/connections/${CONN_ID}/sdn/apply`, () => {
        applied = true
        return HttpResponse.json({ data: { upid: UPID } })
      }),
      http.get('*/api/v1/tasks/:conn/:node/:upid', () => {
        taskReads++
        if (taskReads === 1) return HttpResponse.json({ status: 'running', logs: log(['pve1']) })
        if (taskReads === 2) return HttpResponse.json({ status: 'running', logs: log(['pve1', 'pve2']) })
        return HttpResponse.json({ status: 'stopped', exitstatus: 'OK', logs: [...log(['pve1', 'pve2']), { n: 3, t: 'TASK OK' }] })
      }),
    )

    renderWithProviders(<ClusterSdnTab connId={CONN_ID} />)

    const apply = await screen.findByRole('button', { name: /Apply/ })
    await waitFor(() => expect(apply).toBeEnabled())
    fireEvent.click(apply)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getAllByRole('button', { name: 'Apply' }).at(-1)!)

    const bar = () => screen.getByRole('progressbar', { name: 'SDN apply progress' })
    expect(await screen.findByText('Starting the SDN apply...')).toBeInTheDocument()
    expect(await screen.findByText('Reloading the network on pve1 (1 of 2)', {}, { timeout: 8_000 })).toBeInTheDocument()
    expect(bar()).toHaveAttribute('aria-valuenow', '25')
    expect(await screen.findByText('Reloading the network on pve2 (2 of 2)', {}, { timeout: 8_000 })).toBeInTheDocument()
    expect(await screen.findByText('Checking the nodes: 1 of 2 up to date', {}, { timeout: 10_000 })).toBeInTheDocument()
    expect(screen.getByText('waiting for pve2')).toBeInTheDocument()
    expect(bar()).toHaveAttribute('aria-valuenow', '75')
    expect(await screen.findByText('SDN configuration applied on every node (2)', {}, { timeout: 15_000 })).toBeInTheDocument()
    expect(screen.queryByRole('progressbar', { name: 'SDN apply progress' })).toBeNull()
  }, 45_000)

  it('names the nodes still behind after the apply', async () => {
    server.use(
      http.get(`*/api/v1/connections/${CONN_ID}/sdn/status`, () =>
        HttpResponse.json(statusBody([zoneNode('pve1', 'ok'), zoneNode('pve2', 'error')])),
      ),
      http.post(`*/api/v1/connections/${CONN_ID}/sdn/apply`, () => HttpResponse.json({ data: { upid: UPID } })),
      http.get('*/api/v1/tasks/:conn/:node/:upid', () => HttpResponse.json({ status: 'stopped', exitstatus: 'OK' })),
    )

    renderWithProviders(<ClusterSdnTab connId={CONN_ID} />)

    const apply = await screen.findByRole('button', { name: /Apply/ })
    await waitFor(() => expect(apply).toBeEnabled())
    fireEvent.click(apply)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getAllByRole('button', { name: 'Apply' }).at(-1)!)

    expect(await screen.findByText('SDN configuration applied, but it failed on pve2', {}, { timeout: 25_000 })).toBeInTheDocument()
  }, 40_000)
})

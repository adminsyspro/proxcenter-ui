import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, within } from '@testing-library/react'

import { renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import { server, http, HttpResponse } from '@/__tests__/setup/msw-server'

import ClusterSdnZonesPanel from './ClusterSdnZonesPanel'

const CONN_ID = 'conn-1'

const ZONES = [
  { zone: 'acmeprod', type: 'vxlan', peers: '10.0.0.1,10.0.0.2', managedBy: { kind: 'vdc', name: 'acme-prod' } },
  { zone: 'zsimple', type: 'simple', state: 'new', pending: { mtu: 1400, ipam: 'pve' } },
  { zone: 'zvl', type: 'vlan', bridge: 'vmbr0' },
  { zone: 'zev', type: 'evpn', controller: 'evpn1' },
]

const NODES = [
  { node: 'pve1', status: 'ok' as const, zones: [{ zone: 'zvl', status: 'available' }, { zone: 'acmeprod', status: 'available' }] },
  { node: 'pve2', status: 'pending' as const, zones: [{ zone: 'zvl', status: 'pending' }, { zone: 'acmeprod', status: 'available' }] },
]

const OPTIONS = {
  nodes: [{ node: 'pve1', ip: '10.0.0.1', online: true }, { node: 'pve2', ip: '10.0.0.2', online: true }],
  bridges: [{ iface: 'vmbr0', nodes: ['pve1', 'pve2'], vlanAware: false }],
}

function serveZones() {
  server.use(
    http.get(`*/api/v1/connections/${CONN_ID}/sdn/zones`, () => HttpResponse.json({ data: { zones: ZONES } })),
    http.get(`*/api/v1/connections/${CONN_ID}/sdn/zone-options`, () => HttpResponse.json({ data: OPTIONS })),
  )
}

function rowOf(zone: string) {
  return screen.getByText(zone).closest('[role="row"]') as HTMLElement
}

describe('ClusterSdnZonesPanel', () => {
  afterEach(cleanup)

  it('shows staged values, the staged state and the nodes behind', async () => {
    serveZones()
    renderWithProviders(<ClusterSdnZonesPanel connId={CONN_ID} canManage nodes={NODES} />)

    await screen.findByText('zsimple')
    const simple = within(rowOf('zsimple'))
    expect(simple.getByText('New')).toBeInTheDocument()
    expect(simple.getByText('1400')).toBeInTheDocument()

    expect(within(rowOf('zvl')).getByText('pve2')).toBeInTheDocument()
    expect(within(rowOf('acmeprod')).getByText('Running on 2 nodes')).toBeInTheDocument()
  })

  it('locks the managed zones and the types managed in Proxmox', async () => {
    serveZones()
    renderWithProviders(<ClusterSdnZonesPanel connId={CONN_ID} canManage nodes={NODES} />)

    await screen.findByText('acmeprod')
    expect(within(rowOf('acmeprod')).getAllByLabelText('Managed by the vDC acme-prod: change it from the vDC').length).toBeGreaterThan(0)
    for (const zone of ['acmeprod', 'zev']) {
      for (const b of within(rowOf(zone)).getAllByRole('button')) expect(b).toBeDisabled()
    }
    expect(within(rowOf('zvl')).getByRole('button', { name: 'Edit' })).toBeEnabled()
  })

  it('hides the add button and disables every action without connection.manage', async () => {
    serveZones()
    renderWithProviders(<ClusterSdnZonesPanel connId={CONN_ID} nodes={NODES} />)

    await screen.findByText('zvl')
    expect(screen.queryByRole('button', { name: /Add zone/ })).toBeNull()
    expect(within(rowOf('zvl')).getByRole('button', { name: 'Edit' })).toBeDisabled()
  })

  it('creates a VXLAN zone with the cluster nodes as peers', async () => {
    serveZones()
    let posted: any = null
    server.use(
      http.post(`*/api/v1/connections/${CONN_ID}/sdn/zones`, async ({ request }) => {
        posted = await request.json()
        return HttpResponse.json({ data: { zone: 'zvx' } }, { status: 201 })
      }),
    )
    const onChanged = vi.fn()
    renderWithProviders(<ClusterSdnZonesPanel connId={CONN_ID} canManage nodes={NODES} onChanged={onChanged} />)

    fireEvent.click(await screen.findByRole('button', { name: /Add zone/ }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Zone ID'), { target: { value: 'ZVX' } })
    fireEvent.mouseDown(within(dialog).getByLabelText('Type'))
    fireEvent.click(await screen.findByRole('option', { name: 'VXLAN' }))
    const fill = within(dialog).getByRole('button', { name: 'Cluster nodes' })
    await waitFor(() => expect(fill).toBeEnabled())
    fireEvent.click(fill)
    fireEvent.change(within(dialog).getByLabelText('MTU'), { target: { value: '1450' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(posted).toEqual({ zone: 'zvx', type: 'vxlan', nodes: [], mtu: '1450', ipam: '', peers: '10.0.0.1, 10.0.0.2' })
  })

  it('edits a VLAN zone and warns about a bridge that is not VLAN aware', async () => {
    serveZones()
    let put: any = null
    server.use(
      http.put(`*/api/v1/connections/${CONN_ID}/sdn/zones/zvl`, async ({ request }) => {
        put = await request.json()
        return HttpResponse.json({ data: { zone: 'zvl' } })
      }),
    )
    renderWithProviders(<ClusterSdnZonesPanel connId={CONN_ID} canManage nodes={NODES} />)

    await screen.findByText('zvl')
    fireEvent.click(within(rowOf('zvl')).getByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByLabelText('Zone ID')).toBeDisabled()
    expect(await within(dialog).findByText('This bridge is not VLAN aware: tagged traffic may not pass')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(put).not.toBeNull())
    expect(put).toMatchObject({ nodes: [], mtu: '', ipam: '', bridge: 'vmbr0' })
  })

  it('shows the Proxmox refusal in the dialog', async () => {
    serveZones()
    server.use(
      http.post(`*/api/v1/connections/${CONN_ID}/sdn/zones`, () => HttpResponse.json({ error: "zone: zone ID 'zl' already defined" }, { status: 400 })),
    )
    renderWithProviders(<ClusterSdnZonesPanel connId={CONN_ID} canManage nodes={NODES} />)

    fireEvent.click(await screen.findByRole('button', { name: /Add zone/ }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Zone ID'), { target: { value: 'zl' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))

    expect(await within(dialog).findByText("zone: zone ID 'zl' already defined")).toBeInTheDocument()
  })

  it('deletes a zone after a themed confirmation, and shows a refusal', async () => {
    serveZones()
    let calls = 0
    server.use(
      http.delete(`*/api/v1/connections/${CONN_ID}/sdn/zones/zvl`, () => {
        calls++
        return calls === 1
          ? HttpResponse.json({ error: 'cannot delete zone zvl, used by vnet v1' }, { status: 400 })
          : HttpResponse.json({ data: { zone: 'zvl' } })
      }),
    )
    const onChanged = vi.fn()
    renderWithProviders(<ClusterSdnZonesPanel connId={CONN_ID} canManage nodes={NODES} onChanged={onChanged} />)

    await screen.findByText('zvl')
    fireEvent.click(within(rowOf('zvl')).getByRole('button', { name: 'Delete' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(await within(dialog).findByText('cannot delete zone zvl, used by vnet v1')).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
  })
})

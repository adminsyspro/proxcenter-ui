import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, within } from '@testing-library/react'

import { renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import { server, http, HttpResponse } from '@/__tests__/setup/msw-server'

import ClusterSdnVNetsPanel from './ClusterSdnVNetsPanel'

const CONN_ID = 'conn-1'
const BASE = `*/api/v1/connections/${CONN_ID}/sdn`

const VNETS = [
  { vnet: 'vacme', zone: 'acmeprod', tag: 10000, managedBy: { kind: 'vdc', name: 'acme-prod' } },
  { vnet: 'vwan', zone: 'zvl', tag: 200, alias: 'WAN', managedBy: { kind: 'sharedUplink', name: 'globex' } },
  { vnet: 'vnew', type: 'vnet', state: 'new', pending: { zone: 'zvx', tag: 5000, alias: 'lab' } },
]
const ZONES = [
  { zone: 'acmeprod', type: 'vxlan', managedBy: { kind: 'vdc', name: 'acme-prod' } },
  { zone: 'zvl', type: 'vlan', bridge: 'vmbr0' },
  { zone: 'zvx', type: 'vxlan', state: 'new', pending: { peers: '10.0.0.1' } },
  { zone: 'zs', type: 'simple' },
]

function serve() {
  server.use(
    http.get(`${BASE}/vnets`, () => HttpResponse.json({ data: { vnets: VNETS } })),
    http.get(`${BASE}/zones`, () => HttpResponse.json({ data: { zones: ZONES } })),
  )
}

function rowOf(vnet: string) {
  return screen.getByText(vnet).closest('[role="row"]') as HTMLElement
}

describe('ClusterSdnVNetsPanel', () => {
  afterEach(cleanup)

  it('reads the staged zone and tag of a new VNet', async () => {
    serve()
    renderWithProviders(<ClusterSdnVNetsPanel connId={CONN_ID} canManage />)

    await screen.findByText('vnew')
    const row = within(rowOf('vnew'))
    expect(row.getByText('zvx')).toBeInTheDocument()
    expect(row.getByText('5000')).toBeInTheDocument()
    expect(row.getByText('New')).toBeInTheDocument()
  })

  it('locks a vDC VNet, and lets a shared uplink be edited but not deleted', async () => {
    serve()
    renderWithProviders(<ClusterSdnVNetsPanel connId={CONN_ID} canManage />)

    await screen.findByText('vacme')
    expect(within(rowOf('vacme')).getByRole('button', { name: 'Edit' })).toBeDisabled()
    expect(within(rowOf('vacme')).getByRole('button', { name: 'Delete' })).toBeDisabled()
    expect(within(rowOf('vwan')).getByRole('button', { name: 'Edit' })).toBeEnabled()
    expect(within(rowOf('vwan')).getByRole('button', { name: 'Delete' })).toBeDisabled()
  })

  it('creates a VNet in an open zone, with the tag the zone type asks for', async () => {
    serve()
    let posted: any = null
    server.use(http.post(`${BASE}/vnets`, async ({ request }) => {
      posted = await request.json()
      return HttpResponse.json({ data: { vnet: 'vlab' } }, { status: 201 })
    }))
    const onChanged = vi.fn()
    renderWithProviders(<ClusterSdnVNetsPanel connId={CONN_ID} canManage onChanged={onChanged} />)

    fireEvent.click(await screen.findByRole('button', { name: /Add VNet/ }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.mouseDown(within(dialog).getByLabelText('Zone'))
    const options = await screen.findAllByRole('option')
    expect(options.map(o => o.textContent)).toEqual(['zvl (vlan)', 'zvx (vxlan)', 'zs (simple)'])
    fireEvent.click(screen.getByRole('option', { name: 'zvl (vlan)' }))
    fireEvent.change(within(dialog).getByLabelText('VNet ID'), { target: { value: 'vlab' } })
    fireEvent.change(within(dialog).getByLabelText('VLAN ID'), { target: { value: '310' } })
    fireEvent.change(within(dialog).getByLabelText('Alias'), { target: { value: 'Lab' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(posted).toEqual({ vnet: 'vlab', zone: 'zvl', alias: 'Lab', tag: '310', vlanaware: false })
  })

  it('hides the tag on a Simple zone', async () => {
    serve()
    renderWithProviders(<ClusterSdnVNetsPanel connId={CONN_ID} canManage />)

    fireEvent.click(await screen.findByRole('button', { name: /Add VNet/ }))
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(within(dialog).getByLabelText('VLAN ID')).toBeInTheDocument())
    fireEvent.mouseDown(within(dialog).getByLabelText('Zone'))
    fireEvent.click(await screen.findByRole('option', { name: 'zs (simple)' }))
    expect(within(dialog).queryByLabelText('VLAN ID')).toBeNull()
    expect(within(dialog).queryByLabelText('VNI')).toBeNull()
  })

  it('edits a staged VNet and deletes it after confirmation', async () => {
    serve()
    let put: any = null
    let deleted = false
    server.use(
      http.put(`${BASE}/vnets/vnew`, async ({ request }) => {
        put = await request.json()
        return HttpResponse.json({ data: { vnet: 'vnew' } })
      }),
      http.delete(`${BASE}/vnets/vnew`, () => {
        deleted = true
        return HttpResponse.json({ data: { vnet: 'vnew' } })
      }),
    )
    renderWithProviders(<ClusterSdnVNetsPanel connId={CONN_ID} canManage />)

    await screen.findByText('vnew')
    fireEvent.click(within(rowOf('vnew')).getByRole('button', { name: 'Edit' }))
    let dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByLabelText('VNI')).toHaveValue('5000')
    fireEvent.change(within(dialog).getByLabelText('VNI'), { target: { value: '5001' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(put).toEqual({ alias: 'lab', tag: '5001', vlanaware: false }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(within(rowOf('vnew')).getByRole('button', { name: 'Delete' }))
    dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(deleted).toBe(true))
  })

  it('opens the subnets of a VNet', async () => {
    serve()
    server.use(http.get(`${BASE}/vnets/vnew/subnets`, () => HttpResponse.json({ data: { subnets: [] } })))
    renderWithProviders(<ClusterSdnVNetsPanel connId={CONN_ID} canManage />)

    await screen.findByText('vnew')
    fireEvent.click(within(rowOf('vnew')).getByRole('button', { name: 'Subnets' }))
    expect(await screen.findByText('Subnets of vnew')).toBeInTheDocument()
    expect(await screen.findByText('No subnet on this VNet.')).toBeInTheDocument()
  })
})

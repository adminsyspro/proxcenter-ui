import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, within } from '@testing-library/react'

import { renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import { server, http, HttpResponse } from '@/__tests__/setup/msw-server'

import ClusterSdnSubnetsDialog from './ClusterSdnSubnetsDialog'

const URL = '*/api/v1/connections/conn-1/sdn/vnets/vwan/subnets'
const SUBNET = {
  subnet: 'zvl-10.0.0.0-24', cidr: '10.0.0.0/24', gateway: '10.0.0.1', snat: true,
  dhcpRanges: [{ start: '10.0.0.10', end: '10.0.0.20' }], dnszoneprefix: 'wan.example', state: 'changed',
}

describe('ClusterSdnSubnetsDialog', () => {
  afterEach(cleanup)

  it('lists a subnet on one line with its options and staged state', async () => {
    server.use(http.get(URL, () => HttpResponse.json({ data: { subnets: [SUBNET] } })))
    renderWithProviders(<ClusterSdnSubnetsDialog connId="conn-1" vnet="vwan" canEdit onClose={vi.fn()} onChanged={vi.fn()} />)

    expect(await screen.findByText('10.0.0.0/24')).toBeInTheDocument()
    expect(screen.getByText('gateway 10.0.0.1 · SNAT · DHCP 10.0.0.10-10.0.0.20 · DNS wan.example')).toBeInTheDocument()
    expect(screen.getByText('Changed')).toBeInTheDocument()
  })

  it('adds a subnet with SNAT and DHCP ranges', async () => {
    let posted: any = null
    server.use(
      http.get(URL, () => HttpResponse.json({ data: { subnets: [] } })),
      http.post(URL, async ({ request }) => {
        posted = await request.json()
        return HttpResponse.json({ data: {} }, { status: 201 })
      }),
    )
    const onChanged = vi.fn()
    renderWithProviders(<ClusterSdnSubnetsDialog connId="conn-1" vnet="vwan" canEdit onClose={vi.fn()} onChanged={onChanged} />)

    fireEvent.click(await screen.findByRole('button', { name: /Add subnet/ }))
    fireEvent.change(screen.getByLabelText('CIDR'), { target: { value: '10.50.0.0/24' } })
    const snat = screen.getByRole('switch', { name: 'SNAT' })
    expect(snat).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Gateway'), { target: { value: '10.50.0.1' } })
    fireEvent.click(screen.getByRole('switch', { name: 'SNAT' }))
    fireEvent.change(screen.getByLabelText('DHCP ranges'), { target: { value: '10.50.0.100-10.50.0.199\n\n' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(posted).toEqual({ cidr: '10.50.0.0/24', gateway: '10.50.0.1', snat: true, dhcpRanges: ['10.50.0.100-10.50.0.199'], dnszoneprefix: '' })
  })

  it('edits a subnet without touching its CIDR, and shows a refusal', async () => {
    server.use(
      http.get(URL, () => HttpResponse.json({ data: { subnets: [SUBNET] } })),
      http.put(`${URL}/:subnet`, () => HttpResponse.json({ error: 'Gateway: an address inside 10.0.0.0/24.' }, { status: 400 })),
    )
    renderWithProviders(<ClusterSdnSubnetsDialog connId="conn-1" vnet="vwan" canEdit onClose={vi.fn()} onChanged={vi.fn()} />)

    await screen.findByText('10.0.0.0/24')
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByLabelText('CIDR')).toBeDisabled()
    expect(screen.getByLabelText('DHCP ranges')).toHaveValue('10.0.0.10-10.0.0.20')
    fireEvent.change(screen.getByLabelText('Gateway'), { target: { value: '10.9.9.9' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Gateway: an address inside 10.0.0.0/24.')).toBeInTheDocument()
  })

  it('deletes a subnet after a themed confirmation', async () => {
    let deleted: string | null = null
    server.use(
      http.get(URL, () => HttpResponse.json({ data: { subnets: [SUBNET] } })),
      http.delete(`${URL}/:subnet`, ({ params }) => {
        deleted = String(params.subnet)
        return HttpResponse.json({ data: {} })
      }),
    )
    renderWithProviders(<ClusterSdnSubnetsDialog connId="conn-1" vnet="vwan" canEdit onClose={vi.fn()} onChanged={vi.fn()} />)

    await screen.findByText('10.0.0.0/24')
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    const confirm = await screen.findByText('Delete subnet 10.0.0.0/24? The removal is staged and reaches the nodes on the next apply.')
    fireEvent.click(within(confirm.closest('[role="dialog"]') as HTMLElement).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(deleted).toBe('zvl-10.0.0.0-24'))
  })

  it('is read-only on a VNet ProxCenter manages', async () => {
    server.use(http.get(URL, () => HttpResponse.json({ data: { subnets: [SUBNET] } })))
    renderWithProviders(<ClusterSdnSubnetsDialog connId="conn-1" vnet="vwan" canEdit={false} onClose={vi.fn()} onChanged={vi.fn()} />)

    await screen.findByText('10.0.0.0/24')
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Add subnet/ })).toBeNull()
  })

  it('shows a load failure', async () => {
    server.use(http.get(URL, () => HttpResponse.json({ error: 'no such vnet' }, { status: 404 })))
    renderWithProviders(<ClusterSdnSubnetsDialog connId="conn-1" vnet="vwan" canEdit onClose={vi.fn()} onChanged={vi.fn()} />)
    expect(await screen.findByText('no such vnet')).toBeInTheDocument()
  })
})

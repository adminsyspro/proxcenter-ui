/**
 * Provider review of the vDC interfaces plugged into every VLAN of a bridge:
 * listed on opening, limited to the native VLAN in one click.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, waitFor, within } from '@testing-library/react'

import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'

import VdcOpenNicsDialog from './VdcOpenNicsDialog'

const NIC = {
  vdcName: 'ACME paris', tenantName: 'ACME', connectionId: 'c1', vmid: 101, guestName: 'web',
  guestType: 'qemu', node: 'pve1', nic: 'net0', bridge: 'vmbr0', fixable: true, restart: false,
}
const LXC = { ...NIC, vmid: 102, guestName: 'dns', guestType: 'lxc' }
const PLAIN = { ...NIC, nic: 'net1', bridge: 'vmbr1', fixable: false }

const fetchMock = vi.fn()
const answer = (data: any, status = 200) => ({ ok: status < 400, status, json: async () => data })
const posted = () => fetchMock.mock.calls.filter(c => c[1]?.method === 'POST').map(c => JSON.parse(c[1].body))

function open(scans: any[], result: any = { data: { limited: 1, failed: [] } }, status = 200) {
  fetchMock.mockImplementation(async (_url: string, init?: any) =>
    init?.method === 'POST' ? answer(result, status) : answer({ data: scans.length > 1 ? scans.shift() : scans[0] }))
  renderWithProviders(<VdcOpenNicsDialog onClose={() => {}} />)
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('VdcOpenNicsDialog', () => {
  it('limits the interfaces left selected, then reads the list again', async () => {
    open([{ nics: [NIC, LXC, PLAIN], unread: [] }, { nics: [PLAIN], unread: [] }])

    const row = (await screen.findByText('dns (102)')).closest('tr')!
    fireEvent.click(within(row).getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Limit 1 interface to the native VLAN' }))

    await waitFor(() => expect(posted()).toEqual([{ nics: [{ connectionId: 'c1', vmid: 101, nic: 'net0' }] }]))
    expect(await screen.findByText('1 interface limited to the native VLAN.')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByText('dns (102)')).toBeNull())
  })

  it('selects and clears every interface from the header', async () => {
    open([{ nics: [NIC, LXC, PLAIN], unread: [] }])
    const all = await screen.findByRole('checkbox', { name: 'Select all' })

    expect(screen.getByRole('button', { name: 'Limit 2 interfaces to the native VLAN' })).toBeEnabled()
    fireEvent.click(all)
    expect(screen.getByRole('button', { name: 'Limit to the native VLAN' })).toBeDisabled()
    fireEvent.click(all)
    expect(screen.getByRole('button', { name: 'Limit 2 interfaces to the native VLAN' })).toBeEnabled()
  })

  it('tells an interface that only waits for a restart apart', async () => {
    open([{ nics: [{ ...NIC, fixable: false, restart: true }], unread: [] }])
    const row = (await screen.findByText('Limited once restarted')).closest('tr')!
    expect(within(row).getByRole('checkbox')).toBeDisabled()
  })

  it('offers no selection on a bridge that is not VLAN-aware, and says what to change', async () => {
    open([{ nics: [PLAIN], unread: [] }])

    const row = (await screen.findByText('web (101)')).closest('tr')!
    expect(within(row).getByRole('checkbox')).toBeDisabled()
    expect(within(row).getByText('Bridge not VLAN-aware')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Limit/ })).toBeDisabled()
  })

  it('says when there is none, and names what could not be read', async () => {
    open([{ nics: [], unread: ['lyon', 'dns (102)'] }])

    expect(await screen.findByText('Every vDC interface is limited to its own VLANs.')).toBeInTheDocument()
    expect(screen.getByText('Not read: lyon, dns (102)')).toBeInTheDocument()
  })

  it('names the guests Proxmox refused', async () => {
    open([{ nics: [NIC], unread: [] }], { data: { limited: 0, failed: ['web (101)'] } })

    fireEvent.click(await screen.findByRole('button', { name: /^Limit 1/ }))
    expect(await screen.findByText('Not changed: web (101)')).toBeInTheDocument()
  })

  it('shows the error of a failed read and of a failed correction', async () => {
    fetchMock.mockResolvedValue(answer({ error: 'db down' }, 500))
    const view = renderWithProviders(<VdcOpenNicsDialog onClose={() => {}} />)
    expect(await screen.findByText('db down')).toBeInTheDocument()
    view.unmount()

    open([{ nics: [NIC], unread: [] }], { error: 'refused' }, 403)
    fireEvent.click(await screen.findByRole('button', { name: /^Limit 1/ }))
    expect(await screen.findByText('refused')).toBeInTheDocument()
  })
})

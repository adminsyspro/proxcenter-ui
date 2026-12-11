import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, waitFor } from '@testing-library/react'

import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'

import MyVnetsCard, { addressFill } from './MyVnetsCard'

const fetchMock = vi.fn()
const answer = (body: unknown, ok = true, status = 200) => ({ ok, status, json: async () => body })

const vnet = (id: string, over: Record<string, unknown> = {}) => ({
  id, displayName: id, type: 'vxlan', tag: 10000, subnet: { cidr: '10.0.0.0/24', gateway: '10.0.0.1' }, ipamUsage: { used: 25, usable: 253 }, ...over,
})

describe('addressFill', () => {
  it('is the share of usable addresses in use, none for a pure L2 network', () => {
    expect(addressFill({ subnet: { cidr: 'x', gateway: 'y' } as any, ipamUsage: { used: 50, usable: 200 } })).toBe(25)
    expect(addressFill({ subnet: { cidr: 'x', gateway: 'y' } as any, ipamUsage: { used: 300, usable: 200 } })).toBe(100)
    expect(addressFill({ subnet: null, ipamUsage: { used: 0, usable: 0 } })).toBeNull()
    expect(addressFill({ subnet: { cidr: 'x', gateway: 'y' } as any, ipamUsage: { used: 0, usable: 0 } })).toBeNull()
  })
})

describe('MyVnetsCard', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('lists the networks of the vDC with their segment, subnet and addresses', async () => {
    fetchMock.mockResolvedValue(answer({ data: [vnet('lan'), vnet('dmz', { type: 'vlan', tag: 120, subnet: null, ipamUsage: { used: 0, usable: 0 } })] }))

    renderWithProviders(<MyVnetsCard vdcId="vdc 1" />)

    expect(await screen.findByText('lan')).toBeInTheDocument()
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/vdcs/vdc%201/vnets')
    expect(screen.getByText('2 networks')).toBeInTheDocument()
    expect(screen.getByText('VXLAN 10000')).toBeInTheDocument()
    expect(screen.getByText('10.0.0.0/24')).toBeInTheDocument()
    expect(screen.getByText('25 / 253')).toBeInTheDocument()
    expect(screen.getByText('VLAN 120')).toBeInTheDocument()
    expect(screen.getByText('Layer 2, no addressing')).toBeInTheDocument()
  })

  it('pages past 5 networks', async () => {
    fetchMock.mockResolvedValue(answer({ data: Array.from({ length: 6 }, (_, i) => vnet(`n${i}`)) }))
    renderWithProviders(<MyVnetsCard vdcId="v" />)

    expect(await screen.findByText('1-5 of 6')).toBeInTheDocument()
    expect(screen.queryByText('n5')).toBeNull()
  })

  it('says when the vDC has no network yet', async () => {
    fetchMock.mockResolvedValue(answer({ data: [] }))
    renderWithProviders(<MyVnetsCard vdcId="v" />)

    expect(await screen.findByText('No network yet.')).toBeInTheDocument()
  })

  it('renders nothing for a member who may not see the networks', async () => {
    fetchMock.mockResolvedValue(answer({ error: 'Forbidden' }, false, 403))
    renderWithProviders(<MyVnetsCard vdcId="v" />)

    await waitFor(() => expect(screen.queryByTestId('vdc-vnets')).toBeNull())
  })

  it('renders nothing when the request fails', async () => {
    fetchMock.mockRejectedValue(new Error('offline'))
    renderWithProviders(<MyVnetsCard vdcId="v" />)

    await waitFor(() => expect(screen.queryByTestId('vdc-vnets')).toBeNull())
  })
})

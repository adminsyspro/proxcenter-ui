import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import type { SelectionGuest } from '@/lib/microseg/types'

import SelectionGuestPicker from './SelectionGuestPicker'
import type { PolicyGuest } from './zoneModel'

const guest = (vmid: number, name: string): PolicyGuest => ({ connectionId: 'c1', vmid, name, node: 'pve1', type: 'qemu', status: 'running', tags: [] })

// Three guests share a name, as clones often do: the picker must still list and pick each one apart.
vi.mock('./useGroupGuests', () => ({
  useGroupGuests: () => ({
    guests: [guest(112, 'i317-src'), guest(113, 'i317-src'), guest(118, 'i317-src'), guest(98704, 'nsx-pool-01')],
    loading: false,
    errors: {},
    status: 'ready',
    reload: () => undefined,
  }),
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('group guest picker', () => {
  it('keys the options by guest, so guests with the same name never collide', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const onChange = vi.fn<(next: SelectionGuest[]) => void>()
    renderWithProviders(<SelectionGuestPicker connectionId='c1' clusterIds={['c1']} value={[]} onChange={onChange} label='Guests' placeholder='Pick guests' />)

    const input = screen.getByRole('combobox', { name: 'Guests' })
    fireEvent.mouseDown(input)
    expect(screen.getAllByRole('option')).toHaveLength(4)
    expect(errors.mock.calls.some(args => /same key/.test(String(args[0])))).toBe(false)

    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(['i317-src112 · pve1', 'i317-src113 · pve1', 'i317-src118 · pve1', 'nsx-pool-0198704 · pve1'])
    fireEvent.click(screen.getByRole('option', { name: /nsx-pool-01/ }))
    expect(onChange).toHaveBeenLastCalledWith([{ connection_id: 'c1', type: 'qemu', vmid: 98704, name: 'nsx-pool-01' }])
  })
})

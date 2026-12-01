/**
 * A flow with a group at one end: the dialog, the flow table, the zone panel and the map.
 */

import { describe, expect, it } from 'vitest'
import { within } from '@testing-library/react'

import { screen, fireEvent, waitFor } from '@/__tests__/setup/renderWithProviders'
import type { MicrosegFlow, MicrosegSelection } from '@/lib/microseg/types'

import { calls, flow, mock, reply } from './microsegTestKit'
import { body, db, installFreshMocks, setup, web } from './policyTestKit'
import { node, setup as setupMap } from './zoneMapTestKit'

installFreshMocks()

const group = (id: string, name: string, over: Partial<MicrosegSelection> = {}): MicrosegSelection => ({ id, policy_id: 'p1', name, label: '', color: '#0078d4', rules: [], guests: [], ...over })
const windows = group('s1', 'windows', { label: 'Windows servers' })
const linux = group('s2', 'linux')
const fromGroup: MicrosegFlow = { ...flow('g1'), src_zone_id: '', src_selection_id: 's1', dst_zone_id: 'zd', dst_selection_id: '' }
const toGroup: MicrosegFlow = { ...flow('g2'), src_zone_id: 'zw', src_selection_id: '', dst_zone_id: '', dst_selection_id: 's2', dport: '53', proto: 'udp' }

describe('flow dialog with groups', () => {
  const open = async (selections = [windows, linux]) => {
    setup({ zones: [web(), db()], selections })
    fireEvent.click(await screen.findByRole('button', { name: 'New flow' }))
    return screen.findByRole('dialog')
  }
  const kind = (dialog: HTMLElement, group: string, name: string) =>
    within(within(dialog).getByRole('group', { name: group })).getByRole('button', { name }) as HTMLButtonElement
  const pick = async (dialog: HTMLElement, label: string, option: string) => {
    fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: label }))
    fireEvent.click(await screen.findByRole('option', { name: option }))
  }

  it('creates a flow from a group to a group, sending the two group ids and no zone', async () => {
    mock.routes['POST /flows'] = () => reply(200, { version: 4, flow: flow('new') })
    const dialog = await open()
    fireEvent.click(kind(dialog, 'Source type', 'Group'))
    await pick(dialog, 'Source group', 'Windows servers')
    fireEvent.click(kind(dialog, 'Destination type', 'Group'))
    await pick(dialog, 'Destination group', 'linux')
    fireEvent.change(within(dialog).getByLabelText('Port(s)'), { target: { value: '443' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(calls('POST /flows')).toHaveLength(1))
    expect(body(calls('POST /flows')[0][1] as RequestInit)).toEqual({
      version: 3, src_zone_id: '', src_cidr: '', src_selection_id: 's1', dst_zone_id: '', dst_cidr: '', dst_selection_id: 's2', proto: 'tcp', dport: '443', comment: '', origin: 'manual',
    })
  })

  it('refuses a group with nothing picked, and a CIDR on the two sides still cannot be chosen', async () => {
    const dialog = await open()
    fireEvent.click(kind(dialog, 'Source type', 'Group'))
    await pick(dialog, 'Destination zone', 'db')
    expect((within(dialog).getByRole('button', { name: 'Create' }) as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(kind(dialog, 'Source type', 'CIDR'))
    expect(kind(dialog, 'Destination type', 'CIDR').disabled).toBe(true)
  })

  it('allows a CIDR on the other side of a group', async () => {
    const dialog = await open()
    fireEvent.click(kind(dialog, 'Source type', 'Group'))
    await pick(dialog, 'Source group', 'Windows servers')
    fireEvent.click(kind(dialog, 'Destination type', 'CIDR'))
    fireEvent.change(within(dialog).getByLabelText('Destination CIDR'), { target: { value: '10.0.0.0/8' } })
    expect((within(dialog).getByRole('button', { name: 'Create' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('offers no group when the policy has none', async () => {
    const dialog = await open([])
    expect(kind(dialog, 'Source type', 'Group').disabled).toBe(true)
  })

  it('opens a flow of a group on the group, with the zone of its other end', async () => {
    setup({ zones: [web(), db()], selections: [windows, linux], flows: [fromGroup], section: 'flows' })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit flow' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('combobox', { name: 'Source group' }).textContent).toBe('Windows servers')
    expect(within(dialog).getByRole('combobox', { name: 'Destination zone' }).textContent).toBe('db')
  })
})

describe('flow table with groups', () => {
  it('names the group of a flow by its label, and lists the flows to a group under Groups', async () => {
    setup({ zones: [web(), db()], selections: [windows, linux], flows: [fromGroup, toGroup], section: 'flows' })
    const table = await screen.findByRole('table', { name: 'Flows' })
    expect(await within(table).findByText('Windows servers')).toBeTruthy()
    const groups = within(table).getByRole('rowgroup', { name: 'Groups' })
    expect(within(groups).getByText('linux')).toBeTruthy()
    expect(within(groups).getAllByTestId('group-dot')).toHaveLength(1)
  })
})

describe('the map', () => {
  it('leaves a group flow out and says how many it did not draw', async () => {
    setupMap({ selections: [windows, linux], flows: [fromGroup, toGroup] })
    expect((await screen.findByTestId('map-hidden-group-flows')).textContent).toBe('2 group flows not shown')
  })

  it('names the group in the panel of the zone its flow goes to, with the group glyph', async () => {
    setupMap({ selections: [windows, linux], flows: [fromGroup] })
    fireEvent.click(await node('zone:zd'))
    const panel = await screen.findByRole('complementary', { name: 'Zone db' })
    expect(await within(panel).findByText('Windows servers')).toBeTruthy()
    expect(within(panel).getAllByTestId('group-dot').length).toBeGreaterThan(0)
  })

  it('says nothing without a group flow', async () => {
    setupMap({ selections: [windows], flows: [] })
    await screen.findByRole('region', { name: 'Map of the zones and their flows' })
    expect(screen.queryByTestId('map-hidden-group-flows')).toBeNull()
  })
})

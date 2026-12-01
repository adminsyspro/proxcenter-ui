/**
 * The bar of the Policy sub-tab: four sections shown one at a time, their counts, the dot of a section holding an
 * unapplied change, the choice kept in the browser, a link to a section, and the flows of a group opened from its line.
 */

import { describe, expect, it } from 'vitest'
import { within } from '@testing-library/react'

import { fireEvent, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import type { MicrosegAssignment, MicrosegFlow, MicrosegSelection } from '@/lib/microseg/types'

// The kit first: it mocks the map's stylesheet before MicrosegTab is loaded.
import { flow, mock, policy, renderTab, reply, revisionWithSnapshot } from './microsegTestKit'
import MicrosegTab from './MicrosegTab'
import { changedSections } from './PolicySectionBar'
import { NO_DIFF } from './usePendingChanges'
import { db, installFreshMocks, openPolicySection, setup, vm, web } from './policyTestKit'

installFreshMocks()

const windows: MicrosegSelection = { id: 's1', policy_id: 'p1', name: 'windows', label: 'Windows servers', color: '#0078d4', rules: [], guests: [] }
const linux: MicrosegSelection = { id: 's2', policy_id: 'p1', name: 'linux', label: '', color: '#e95420', rules: [], guests: [] }
const rule: MicrosegAssignment = { id: 'a1', policy_id: 'p1', position: 1, zone_id: 'zw', match: [{ field: 'name', op: 'starts_with', value: 'web-' }], comment: '' }
const fromWindows: MicrosegFlow = { ...flow('g1'), src_zone_id: '', src_selection_id: 's1', dst_zone_id: 'zd', dst_selection_id: '' }
const zoneFlow: MicrosegFlow = { ...flow('f1'), src_zone_id: 'zw', dst_zone_id: 'zd', dport: '5432' }

const sectionButton = (name: string) => screen.getByRole('tab', { name: new RegExp(`^${name}\\b`) })
const shownRegions = () => ['Zones', 'Assignment rules', 'Groups', 'Flows'].filter(name => screen.queryByRole('region', { name }) !== null)

describe('the sections of the Policy sub-tab', () => {
  it('shows one section at a time, the zones first, each with its count', async () => {
    setup({ zones: [web(), db()], flows: [zoneFlow, fromWindows], selections: [windows, linux], assignments: [rule] })
    expect(await screen.findByRole('region', { name: 'Zones' })).toBeTruthy()
    expect(shownRegions()).toEqual(['Zones'])
    expect(within(screen.getByRole('tablist', { name: 'Policy sections' })).getAllByRole('tab').map(b => b.getAttribute('aria-label')))
      .toEqual(['Zones 2', 'Assignment rules 1', 'Groups 2', 'Flows 2'])
    expect(sectionButton('Zones').getAttribute('aria-selected')).toBe('true')

    await openPolicySection('Flows')
    expect(shownRegions()).toEqual(['Flows'])
    expect(sectionButton('Flows').getAttribute('aria-selected')).toBe('true')
    await openPolicySection('Groups')
    expect(shownRegions()).toEqual(['Groups'])
    await openPolicySection('Assignment rules')
    expect(shownRegions()).toEqual(['Assignment rules'])
  })

  it('keeps the actions of the row whatever the section', async () => {
    setup({ zones: [web()], section: 'groups' })
    const slot = await screen.findByTestId('microseg-actions-slot')
    expect(await within(slot).findByRole('button', { name: 'New zone' })).toBeTruthy()
    expect(within(slot).getByRole('button', { name: 'New flow' })).toBeTruthy()
  })

  it('keeps the section chosen in this browser for the next visit', async () => {
    const { unmount } = setup({ zones: [web()] })
    await openPolicySection('Groups')
    expect(window.localStorage.getItem('microseg.policySection')).toBe('groups')
    unmount()
    setup({ zones: [web()] })
    expect(await screen.findByRole('region', { name: 'Groups' })).toBeTruthy()
    expect(shownRegions()).toEqual(['Groups'])
  })

  it('shows the zones while the draft has none, whatever was chosen before', async () => {
    setup({ section: 'flows' })
    expect(await screen.findByRole('region', { name: 'Zones' })).toBeTruthy()
    expect(shownRegions()).toEqual(['Zones'])
    expect(sectionButton('Zones').getAttribute('aria-selected')).toBe('true')
  })

  it('marks the section that holds a change not applied yet', async () => {
    // The applied revision has the same zones and flows: only the group is new.
    mock.routes['GET /revisions?limit=1'] = () => reply(200, { revisions: [revisionWithSnapshot([web(), db()], [zoneFlow])] })
    setup({ zones: [web(), db()], flows: [zoneFlow], selections: [linux], pending_changes: true })
    expect(await screen.findByRole('tab', { name: 'Groups 1, Changes not applied yet' })).toBeTruthy()
    expect(sectionButton('Zones').getAttribute('aria-label')).toBe('Zones 2')
    expect(sectionButton('Flows').getAttribute('aria-label')).toBe('Flows 1')
  })

  it('opens the flows of a group from its line, filtered on its label', async () => {
    setup({ zones: [web(), db()], flows: [zoneFlow, fromWindows], selections: [windows, linux], section: 'groups' })
    const line = await screen.findByRole('listitem', { name: /windows/ })
    // A group no flow cites has no chip.
    expect(within(screen.getByRole('listitem', { name: /linux/ })).queryByText(/flow/)).toBeNull()
    fireEvent.click(within(line).getByText('1 flow'))
    const flows = await screen.findByRole('region', { name: 'Flows' })
    expect((screen.getByRole('textbox', { name: 'Search zones, rules, groups and flows' }) as HTMLInputElement).value).toBe('Windows servers')
    expect(within(flows).getByText('Windows servers')).toBeTruthy()
    expect(within(flows).queryByText('tcp/5432')).toBeNull()
  })
})

describe('the search of the four sections', () => {
  const search = () => screen.getByRole('textbox', { name: 'Search zones, rules, groups and flows' })
  const type = (text: string) => fireEvent.change(search(), { target: { value: text } })
  const tabNames = () => within(screen.getByRole('tablist', { name: 'Policy sections' })).getAllByRole('tab').map(b => b.getAttribute('aria-label'))

  it('sits on the row of the sections and counts what matches in each tab', async () => {
    setup({ zones: [web(), db()], flows: [zoneFlow, fromWindows], selections: [windows, linux], assignments: [rule], vms: [vm(100, 'web-1', ['zone-web'])] })
    expect(within(await screen.findByRole('tablist', { name: 'Policy sections' })).queryByRole('textbox')).toBeNull()
    expect(search().closest('[class*=MuiBox-root]')?.contains(screen.getByRole('tablist', { name: 'Policy sections' }))).toBe(true)

    type('windows')
    // The zones hold no "windows", one group does, by its name and label, and so does the flow from it.
    await waitFor(() => expect(tabNames()).toEqual(['Zones 0', 'Assignment rules 0', 'Groups 1', 'Flows 1']))
    expect(screen.getByText('No zone matches the search.')).toBeTruthy()
    await openPolicySection('Assignment rules')
    expect(screen.getByText('No rule matches the search.')).toBeTruthy()
    await openPolicySection('Groups')
    const groups = screen.getByRole('region', { name: 'Groups' })
    expect(within(groups).getByRole('listitem', { name: /windows/ })).toBeTruthy()
    expect(within(groups).queryByRole('listitem', { name: /linux/ })).toBeNull()
    await openPolicySection('Flows')
    expect(within(screen.getByRole('region', { name: 'Flows' })).queryByText('tcp/5432')).toBeNull()

    // Clearing gives every list and count back.
    fireEvent.click(screen.getByRole('button', { name: 'Clear the search' }))
    await waitFor(() => expect(tabNames()).toEqual(['Zones 2', 'Assignment rules 1', 'Groups 2', 'Flows 2']))
    expect((search() as HTMLInputElement).value).toBe('')
  })

  it('finds a zone by the name of a member, a rule by what it says, a group by a criterion', async () => {
    setup({ zones: [web(), db()], selections: [{ ...linux, rules: [[{ field: 'name', op: 'contains', value: 'ubuntu' }]] }], assignments: [rule], vms: [vm(100, 'web-1', ['zone-web'])] })
    await screen.findByRole('region', { name: 'Zones' })
    type('WEB-1')
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Zones' })).queryByRole('listitem', { name: 'db' })).toBeNull())
    expect(within(screen.getByRole('region', { name: 'Zones' })).getByRole('listitem', { name: 'web' })).toBeTruthy()
    type('starts with web-')
    await waitFor(() => expect(tabNames()[1]).toBe('Assignment rules 1'))
    type('ubuntu')
    await waitFor(() => expect(tabNames()[2]).toBe('Groups 1'))
  })
})

describe('a link to a section', () => {
  it('opens the Policy sub-tab on the section it names', async () => {
    mock.routes['GET /policy'] = () => reply(200, policy({ zones: [web()], selections: [linux] }))
    renderTab(<MicrosegTab connectionId='c1' initialSubTab='policy' initialPolicySection='groups' />)
    expect(await screen.findByRole('region', { name: 'Groups' })).toBeTruthy()
    expect(shownRegions()).toEqual(['Groups'])
  })
})

describe('changedSections', () => {
  it('tells which sections the diff touches', () => {
    expect(changedSections(null)).toEqual({ zones: false, rules: false, groups: false, flows: false })
    expect(changedSections(NO_DIFF)).toEqual({ zones: false, rules: false, groups: false, flows: false })
    expect(changedSections({ ...NO_DIFF, members: 2 }).zones).toBe(true)
    expect(changedSections({ ...NO_DIFF, prefix: true }).zones).toBe(true)
    expect(changedSections({ ...NO_DIFF, removedExceptions: [{} as never] }).zones).toBe(true)
    expect(changedSections({ ...NO_DIFF, assignments: { ...NO_DIFF.assignments, moved: ['a1'] } })).toEqual({ zones: false, rules: true, groups: false, flows: false })
    expect(changedSections({ ...NO_DIFF, selections: { ...NO_DIFF.selections, removed: ['s1'] } }).groups).toBe(true)
    expect(changedSections({ ...NO_DIFF, removedFlows: [{} as never] }).flows).toBe(true)
  })
})

/**
 * A guest an assignment rule placed in a zone has no tag to remove: the assign dialog and the zone details offer
 * "Exclude from rules" (a pending member of the zone `_none`) in place of a tag removal the rule would undo.
 */

import { describe, expect, it } from 'vitest'
import { within } from '@testing-library/react'

import { screen, fireEvent, waitFor } from '@/__tests__/setup/renderWithProviders'

import { GUESTS_ROUTE, REVISION_HEAD, calls, mock, policy, renderTab, reply } from './microsegTestKit'
import { body, installFreshMocks, setup, vm, web } from './policyTestKit'

installFreshMocks()

const member = (vmid: number, origin: string) => ({ node: 'pve1', type: 'qemu', vmid, name: `web-${vmid}`, zone_id: 'zw', origin, selections: [], state: 'placed' })
const guests = [vm(100, 'web-100', []), vm(101, 'web-101', ['zone-web'])]

function withRules() {
  mock.routes['GET /membership'] = () => reply(200, { computed: true, guests: [member(100, 'a1'), member(101, 'tag')] })
  mock.routes['POST /members'] = () => reply(200, { version: 4 })
  return setup({ zones: [web()], vms: guests })
}

async function openDialog() {
  const row = await screen.findByRole('listitem', { name: 'web' })
  fireEvent.click(await within(row).findByRole('button', { name: 'Assign guests' }))
  return screen.findByRole('dialog', { name: 'Assign guests to web' })
}

describe('assign dialog: members placed by a rule', () => {
  it('marks the rule-placed member and says unticking it excludes it from the rules', async () => {
    withRules()
    const dialog = await openDialog()
    const byRule = await within(dialog).findByRole('listitem', { name: 'web-100' })
    expect(await within(byRule).findByText('By rule')).toBeTruthy()
    expect(within(await within(dialog).findByRole('listitem', { name: 'web-101' })).getByText('Member')).toBeTruthy()

    fireEvent.click(within(byRule).getByRole('checkbox', { name: 'web-100' }))
    expect(within(byRule).getByText('Will be excluded from rules')).toBeTruthy()
    expect(within(byRule).queryByText('Will be removed')).toBeNull()
  })

  it('sends the exclusion as a pending member of the zone _none, and the tag removal of a tagged member as before', async () => {
    withRules()
    const dialog = await openDialog()
    fireEvent.click(within(await within(dialog).findByRole('listitem', { name: 'web-100' })).getByRole('checkbox', { name: 'web-100' }))
    fireEvent.click(within(await within(dialog).findByRole('listitem', { name: 'web-101' })).getByRole('checkbox', { name: 'web-101' }))
    fireEvent.click(within(dialog).getByRole('button', { name: /^Save/ }))

    await waitFor(() => expect(calls('POST /members')).toHaveLength(2))
    const sent = calls('POST /members').map(c => body(c[1] as RequestInit))
    expect(sent).toContainEqual({ version: 3, zone_id: '', guests: [{ node: 'pve1', type: 'qemu', vmid: 101 }] })
    expect(sent.some(b => b.zone_id === '_none' && b.guests[0].vmid === 100)).toBe(true)
  })
})

describe('zone details: members placed by a rule', () => {
  it('shows the rule mark and excludes the member from the rules instead of removing a tag', async () => {
    withRules()
    const card = await screen.findByRole('listitem', { name: 'web' })
    fireEvent.click(await within(card).findByRole('button', { name: 'Show details of web' }))
    const details = await screen.findByRole('region', { name: 'Details of web' })
    const line = await within(details).findByRole('listitem', { name: 'web-100' })
    expect(await within(line).findByText('By rule')).toBeTruthy()
    expect(within(await within(details).findByRole('listitem', { name: 'web-101' })).queryByText('By rule')).toBeNull()
    expect(within(await within(details).findByRole('listitem', { name: 'web-101' })).getByRole('button', { name: 'Remove from zone' })).toBeTruthy()

    fireEvent.click(within(line).getByRole('button', { name: 'Exclude from rules' }))
    await waitFor(() => expect(calls('POST /members')).toHaveLength(1))
    expect(body(calls('POST /members')[0][1] as RequestInit)).toEqual({ version: 3, zone_id: '_none', guests: [{ node: 'pve1', type: 'qemu', vmid: 100 }] })
  })
})

describe('zone details: the rule that placed a member', () => {
  it('says the number of the rule, in the order of the draft', async () => {
    const rule = (id: string, position: number) => ({ id, policy_id: 'p1', position, zone_id: 'zw', match: [{ field: 'name' as const, op: 'equals' as const, value: id }], comment: '' })
    mock.routes['GET /membership'] = () => reply(200, { computed: true, guests: [member(100, 'a1'), member(101, 'tag')] })
    mock.routes[`GET ${GUESTS_ROUTE}`] = () => reply(200, { data: { vms: guests } })
    mock.routes['GET /policy'] = () => reply(200, policy({ zones: [web()], assignments: [rule('a1', 1), rule('a0', 0)], last_revision: REVISION_HEAD }))
    window.localStorage.setItem('microseg.subTab', 'policy')
    renderTab()
    const card = await screen.findByRole('listitem', { name: 'web' })
    fireEvent.click(await within(card).findByRole('button', { name: 'Show details of web' }))
    const details = await screen.findByRole('region', { name: 'Details of web' })
    const line = await within(details).findByRole('listitem', { name: 'web-100' })
    expect(await within(line).findByText('By rule 2')).toBeTruthy()
  })
})

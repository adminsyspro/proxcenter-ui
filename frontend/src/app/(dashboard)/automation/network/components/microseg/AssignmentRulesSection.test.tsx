import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { SWRConfig } from 'swr'

import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import type { MicrosegAssignment } from '@/lib/microseg/types'

import AssignmentRulesSection from './AssignmentRulesSection'
import { MicrosegWriteContext } from './microsegAccess'
import { policy } from './microsegTestKit'
import { db, web } from './policyTestKit'

const fetchMock = vi.fn()
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) })
const rule = (n: number, over: Partial<MicrosegAssignment> = {}): MicrosegAssignment => ({
  id: `a${n}`, policy_id: 'p1', position: n - 1, zone_id: n % 2 ? 'zw' : 'zd', match: [{ field: 'name', op: 'starts_with', value: `app${n}-` }], comment: '', ...over,
})
const placed = (vmid: number, origin: string) => ({ node: 'pve1', type: 'qemu', vmid, name: `vm${vmid}`, zone_id: 'zw', origin, selections: [], state: 'placed' })

const reloadPolicy = vi.fn(async () => undefined)

function show(assignments: MicrosegAssignment[], canWrite = true) {
  return renderWithProviders(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, revalidateOnMount: true, errorRetryCount: 0 }}>
      <MicrosegWriteContext.Provider value={canWrite}>
        <AssignmentRulesSection connectionId='c1' policy={policy({ zones: [web(), db()], assignments })} reloadPolicy={reloadPolicy} />
      </MicrosegWriteContext.Provider>
    </SWRConfig>,
  )
}

beforeEach(() => {
  fetchMock.mockReset()
  reloadPolicy.mockClear()
  fetchMock.mockImplementation(async (url: string) => {
    if (String(url).endsWith('/membership')) return reply(200, { computed: true, guests: [placed(1, 'a1'), placed(2, 'a1'), placed(3, 'tag'), placed(4, 'a2')] })
    return reply(200, { version: 4 })
  })
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const calls = (suffix: string) => fetchMock.mock.calls.filter(([url]) => String(url).endsWith(suffix))

describe('assignment rules section', () => {
  it('lists one line per rule, in position order, with its summary and the guests it places', async () => {
    show([rule(2), rule(1)])
    const rows = await screen.findAllByRole('listitem')
    expect(rows.map(r => r.getAttribute('aria-label'))).toEqual(['Rule 1', 'Rule 2'])
    expect(within(rows[0]).getByText('name starts with app1-')).toBeTruthy()
    await waitFor(() => expect(within(rows[0]).getByText('2 guests')).toBeTruthy())
    expect(within(rows[1]).getByText('1 guest')).toBeTruthy()
  })

  it('says the count is that of the last application', async () => {
    show([rule(1)])
    const rows = await screen.findAllByRole('listitem')
    await waitFor(() => expect(within(rows[0]).getByText('2 guests')).toBeTruthy())
    expect(within(rows[0]).getByLabelText('Guests this rule places in its zone, as last applied')).toBeTruthy()
  })

  it('says so when there is no rule', () => {
    show([])
    expect(screen.getByText('No assignment rule yet.')).toBeTruthy()
  })

  it('moves a rule down with its new position and the version of the draft, then reloads', async () => {
    show([rule(1), rule(2), rule(3)])
    const first = (await screen.findAllByRole('listitem'))[0]
    fireEvent.click(within(first).getByRole('button', { name: 'Move rule down' }))
    await waitFor(() => expect(calls('/assignments/a1/move')).toHaveLength(1))
    expect(JSON.parse(calls('/assignments/a1/move')[0][1].body)).toEqual({ position: 1, expected_version: 3 })
    await waitFor(() => expect(reloadPolicy).toHaveBeenCalled())
  })

  it('moves a rule up one place', async () => {
    show([rule(1), rule(2), rule(3)])
    const third = (await screen.findAllByRole('listitem'))[2]
    fireEvent.click(within(third).getByRole('button', { name: 'Move rule up' }))
    await waitFor(() => expect(calls('/assignments/a3/move')).toHaveLength(1))
    expect(JSON.parse(calls('/assignments/a3/move')[0][1].body)).toEqual({ position: 1, expected_version: 3 })
  })

  it('cannot move the first rule up nor the last one down', async () => {
    show([rule(1), rule(2)])
    const rows = await screen.findAllByRole('listitem')
    expect((within(rows[0]).getByRole('button', { name: 'Move rule up' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(rows[1]).getByRole('button', { name: 'Move rule down' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('pages the rules ten per page', async () => {
    show(Array.from({ length: 12 }, (_, i) => rule(i + 1)))
    expect(await screen.findAllByRole('listitem')).toHaveLength(10)
    expect(screen.getByText('1-10 of 12')).toBeTruthy()
  })

  it('opens the detail of a rule behind its chevron', async () => {
    show([rule(1, { comment: 'front servers' })])
    fireEvent.click(await screen.findByRole('button', { name: 'Show details of rule 1' }))
    expect(screen.getByText('front servers')).toBeTruthy()
  })

  it('deletes a rule after a confirmation, with the version of the draft', async () => {
    show([rule(1)])
    fireEvent.click(await screen.findByRole('button', { name: 'Delete rule' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(calls('/assignments/a1')).toHaveLength(1))
    expect(calls('/assignments/a1')[0][1].method).toBe('DELETE')
    expect(JSON.parse(calls('/assignments/a1')[0][1].body)).toEqual({ version: 3 })
  })

  it('opens the dialog from the add button and from the edit button of a rule', async () => {
    show([rule(1)])
    fireEvent.click(screen.getByRole('button', { name: 'Add a rule' }))
    expect(await screen.findByRole('dialog', { name: 'New assignment rule' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Edit rule' }))
    expect(await screen.findByRole('dialog', { name: 'Edit assignment rule' })).toBeTruthy()
  })

  it('disables every write for a viewer, and still opens the details', async () => {
    show([rule(1), rule(2)], false)
    const rows = await screen.findAllByRole('listitem')
    for (const name of ['Move rule down', 'Edit rule', 'Delete rule']) expect((within(rows[0]).getByRole('button', { name }) as HTMLButtonElement).disabled, name).toBe(true)
    expect((screen.getByRole('button', { name: 'Add a rule' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Show details of rule 1' }))
    expect(screen.getByText('Comment')).toBeTruthy()
  })
})

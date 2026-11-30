import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { SWRConfig } from 'swr'

import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import type { MicrosegSelection } from '@/lib/microseg/types'

import { MicrosegWriteContext } from './microsegAccess'
import { flow, policy } from './microsegTestKit'
import { db, web } from './policyTestKit'
import SelectionsSection from './SelectionsSection'

const fetchMock = vi.fn()
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) })
const group = (n: number, over: Partial<MicrosegSelection> = {}): MicrosegSelection => ({
  id: `s${n}`, policy_id: 'p1', name: `grp${n}`, label: '', color: '#3b82f6', rules: [[{ field: 'name', op: 'starts_with', value: `app${n}-` }]], guests: [], ...over,
})
const member = (vmid: number, ids: string[]) => ({ node: 'pve1', type: 'qemu', vmid, name: `vm${vmid}`, zone_id: 'zw', origin: 'tag', selections: ids, state: 'placed' })

const reloadPolicy = vi.fn(async () => undefined)

function show(selections: MicrosegSelection[], opts: { canWrite?: boolean; flows?: ReturnType<typeof flow>[] } = {}) {
  return renderWithProviders(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, revalidateOnMount: true, errorRetryCount: 0 }}>
      <MicrosegWriteContext.Provider value={opts.canWrite ?? true}>
        <SelectionsSection connectionId='c1' policy={policy({ zones: [web(), db()], selections, flows: opts.flows ?? [] })} reloadPolicy={reloadPolicy} />
      </MicrosegWriteContext.Provider>
    </SWRConfig>,
  )
}

beforeEach(() => {
  fetchMock.mockReset()
  reloadPolicy.mockClear()
  fetchMock.mockImplementation(async (url: string) => {
    if (String(url).endsWith('/membership')) return reply(200, { computed: true, guests: [member(1, ['s1']), member(2, ['s1']), member(3, ['s2']), member(4, [])] })
    return reply(200, { version: 4 })
  })
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const calls = (suffix: string) => fetchMock.mock.calls.filter(([url]) => String(url).endsWith(suffix))

describe('groups section', () => {
  it('lists one line per group with its summary and its members', async () => {
    show([group(2), group(1, { guests: [{ connection_id: 'c1', type: 'qemu', vmid: 9, name: 'db-9' }] })])
    const rows = await screen.findAllByRole('listitem')
    expect(rows.map(r => r.getAttribute('aria-label'))).toEqual(['Group grp1', 'Group grp2'])
    expect(within(rows[0]).getByText('name starts with app1- or 1 guest picked')).toBeTruthy()
    await waitFor(() => expect(within(rows[0]).getByText('2 members')).toBeTruthy())
    expect(within(rows[1]).getByText('1 member')).toBeTruthy()
  })

  it('says the count is that of the last application', async () => {
    show([group(1)])
    const rows = await screen.findAllByRole('listitem')
    await waitFor(() => expect(within(rows[0]).getByText('2 members')).toBeTruthy())
    expect(within(rows[0]).getByLabelText('Guests of the group placed in an active zone, as last applied')).toBeTruthy()
  })

  it('says so when there is no group', () => {
    show([])
    expect(screen.getByText('No group yet.')).toBeTruthy()
  })

  it('opens the detail behind the chevron', async () => {
    show([group(1, { label: 'Apps' })])
    fireEvent.click(await screen.findByRole('button', { name: 'Show details of group grp1' }))
    expect(screen.getByText('Apps')).toBeTruthy()
  })

  it('says by how many flows a group is used in a themed dialog when its deletion is refused', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return reply(409, { code: 'IN_USE', error: 'microseg: in use: the selection is used by 2 flow(s)' })
      return reply(200, { computed: true, guests: [] })
    })
    show([group(1)], { flows: [{ ...flow('f1'), src_selection_id: 's1' }, { ...flow('f2'), dst_selection_id: 's1' }] })
    fireEvent.click(await screen.findByRole('button', { name: 'Delete group' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(within(dialog).getByText('This group is used by 2 flows. Remove the flow first.')).toBeTruthy())
    expect(calls('/selections/s1')[0][1].method).toBe('DELETE')
    expect(JSON.parse(calls('/selections/s1')[0][1].body)).toEqual({ version: 3 })
  })

  it('deletes with the version of the draft, reloads and closes the dialog', async () => {
    show([group(1)])
    fireEvent.click(await screen.findByRole('button', { name: 'Delete group' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(reloadPolicy).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('disables the write controls without the right to write', async () => {
    show([group(1)], { canWrite: false })
    const row = (await screen.findAllByRole('listitem'))[0]
    expect((within(row).getByRole('button', { name: 'Edit group' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(row).getByRole('button', { name: 'Delete group' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Add a group' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

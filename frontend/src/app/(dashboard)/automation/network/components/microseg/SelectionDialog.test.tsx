import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { SWRConfig } from 'swr'

import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import type { MicrosegSelection } from '@/lib/microseg/types'

import { MicrosegWriteContext } from './microsegAccess'
import { policy, zone } from './microsegTestKit'
import SelectionDialog from './SelectionDialog'

const fetchMock = vi.fn()
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) })
const ref = (vmid: number) => ({ node: 'pve1', type: 'qemu' as const, vmid, name: `vm${vmid}` })
const placed = (vmid: number, zoneId: string) => ({ ...ref(vmid), zone_id: zoneId, origin: 'tag', selections: [], state: 'placed' })

const zones = [zone('zw', { name: 'web', state: 'enforce' }), zone('zo', { name: 'off', state: 'disabled' })]
const draft = (over = {}) => policy({ zones, ...over })
const existing: MicrosegSelection = { id: 's1', policy_id: 'p1', name: 'windows', label: 'Windows hosts', color: '#3b82f6', rules: [[{ field: 'os', op: 'equals', value: 'windows' }]], guests: [] }

const onClose = vi.fn()
const reloadPolicy = vi.fn(async () => undefined)
const calls = (suffix: string) => fetchMock.mock.calls.filter(([url]) => String(url).endsWith(suffix))

function answer() {
  fetchMock.mockImplementation(async (url: string) => {
    const u = String(url)
    if (u.endsWith('/membership/preview')) return reply(200, { computed: true, matches: [ref(1), ref(2)], moves: [], deferred: [] })
    if (u.endsWith('/membership')) return reply(200, { computed: true, guests: [placed(1, 'zw'), placed(2, 'zo')] })
    if (u.includes('/selections')) return reply(200, { version: 4, selection: {} })
    return reply(404, {})
  })
}

function open(over: { selection?: MicrosegSelection | null; canWrite?: boolean; existing?: MicrosegSelection[] } = {}) {
  return renderWithProviders(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, revalidateOnMount: true, errorRetryCount: 0 }}>
      <MicrosegWriteContext.Provider value={over.canWrite ?? true}>
        <SelectionDialog open connectionId='c1' policy={draft({ selections: over.existing ?? [] })} selection={over.selection ?? null} reloadPolicy={reloadPolicy} onClose={onClose} />
      </MicrosegWriteContext.Provider>
    </SWRConfig>,
  )
}

const typeValue = (text: string) => fireEvent.change(screen.getByRole('textbox', { name: 'Value of criterion 1' }), { target: { value: text } })

beforeEach(() => {
  fetchMock.mockReset()
  onClose.mockClear()
  reloadPolicy.mockClear()
  answer()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('group dialog', () => {
  it('lets the name be typed for a new group and freezes it when editing', () => {
    open()
    expect((screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement).disabled).toBe(false)
    cleanup()
    open({ selection: existing })
    const name = screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement
    expect(name.disabled).toBe(true)
    expect(name.value).toBe('windows')
  })

  it('names each rule as a group, so the criteria of two rules are told apart', () => {
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Add a rule' }))
    const second = screen.getByRole('group', { name: 'Rule 2' })
    fireEvent.change(within(second).getByRole('textbox', { name: 'Value of criterion 1' }), { target: { value: 'db-' } })
    expect((within(screen.getByRole('group', { name: 'Rule 1' })).getByRole('textbox', { name: 'Value of criterion 1' }) as HTMLInputElement).value).toBe('')
    expect((within(second).getByRole('textbox', { name: 'Value of criterion 1' }) as HTMLInputElement).value).toBe('db-')
  })

  it('refuses a name that is invalid or already taken and keeps Save disabled', () => {
    open({ existing: [existing] })
    typeValue('w')
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: '1bad' } })
    expect(screen.getByText(/starting with a letter/)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'windows' } })
    expect(screen.getByText('A group already has this name.')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'linux' } })
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('splits the preview into the members and the guests that match outside any active zone', async () => {
    open({ selection: existing })
    const members = await screen.findByTestId('group-members')
    expect(within(members).getByText('1 member')).toBeTruthy()
    expect(within(members).getByRole('listitem', { name: 'vm1' })).toBeTruthy()
    const outside = screen.getByTestId('group-outside')
    expect(within(outside).getByText('1 guest matches, outside any active zone')).toBeTruthy()
    expect(within(outside).getByRole('listitem', { name: 'vm2' })).toBeTruthy()
    expect(within(members).queryByRole('listitem', { name: 'vm2' })).toBeNull()
    expect(members.querySelector('.MuiChip-root')).toBeNull()
    expect(JSON.parse(calls('/membership/preview')[0][1].body)).toEqual({ rules: existing.rules })
  })

  it('creates a group with its rules and the version of the draft, then reloads and closes', async () => {
    open()
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'web-tier' } })
    typeValue('web-')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(calls('/selections')).toHaveLength(1))
    const [, init] = calls('/selections')[0]
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toMatchObject({ version: 3, name: 'web-tier', rules: [[{ field: 'name', op: 'starts_with', value: 'web-' }]], guests: [] })
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(reloadPolicy).toHaveBeenCalled()
  })

  it('edits through PUT on the id of the group', async () => {
    open({ selection: existing })
    fireEvent.change(screen.getByRole('textbox', { name: 'Label' }), { target: { value: 'Win' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(calls('/selections/s1')).toHaveLength(1))
    expect(calls('/selections/s1')[0][1].method).toBe('PUT')
    expect(JSON.parse(calls('/selections/s1')[0][1].body)).toMatchObject({ name: 'windows', label: 'Win' })
  })

  it('needs a rule or a guest', () => {
    open({ selection: { ...existing, rules: [] } })
    expect(screen.getByText('Add at least one rule or one guest.')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows a refused save in the dialog and keeps the input', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/selections')) return reply(409, { code: 'VERSION_CONFLICT' })
      return reply(200, { computed: true, matches: [], moves: [], deferred: [], guests: [] })
    })
    open({ selection: existing })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(reloadPolicy).toHaveBeenCalled())
    expect(onClose).not.toHaveBeenCalled()
    expect((screen.getByRole('textbox', { name: 'Label' }) as HTMLInputElement).value).toBe('Windows hosts')
  })

  it('has no Save without the right to write', () => {
    open({ selection: existing, canWrite: false })
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
  })
})

describe('group dialog on a shared policy', () => {
  it('previews every cluster, keeps the same VMID of two clusters apart and names the cluster of each line', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url)
      if (u.endsWith('/c1/membership/preview')) return reply(200, { computed: true, matches: [ref(100)], moves: [], deferred: [] })
      if (u.endsWith('/c2/membership/preview')) return reply(200, { computed: true, matches: [ref(100)], moves: [], deferred: [] })
      if (u.endsWith('/c1/membership')) return reply(200, { computed: true, guests: [placed(100, 'zw')] })
      if (u.endsWith('/c2/membership')) return reply(200, { computed: true, guests: [placed(100, 'zo')] })
      return reply(404, {})
    })
    renderWithProviders(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, revalidateOnMount: true, errorRetryCount: 0 }}>
        <MicrosegWriteContext.Provider value>
          <SelectionDialog open connectionId='c1' clusterIds={['c1', 'c2']} clusterName={id => (id === 'c1' ? 'PVE-PROD' : 'PVE-DR')} policy={draft()} selection={existing} reloadPolicy={reloadPolicy} onClose={onClose} />
        </MicrosegWriteContext.Provider>
      </SWRConfig>,
    )
    const members = await screen.findByTestId('group-members')
    expect(within(members).getAllByRole('listitem')).toHaveLength(1)
    expect(within(members).getByText('PVE-PROD')).toBeTruthy()
    expect(within(screen.getByTestId('group-outside')).getAllByRole('listitem')).toHaveLength(1)
    expect(within(screen.getByTestId('group-outside')).getByText('PVE-DR')).toBeTruthy()
    expect(calls('/membership/preview')).toHaveLength(2)
  })

  it.each([
    ['rejected', () => reply(500, {})],
    ['not computed', () => reply(200, { computed: false, matches: [], moves: [], deferred: [] })],
  ])('says the counts are partial when a cluster is %s', async (_name, other) => {
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url)
      if (u.endsWith('/c1/membership/preview')) return reply(200, { computed: true, matches: [ref(100)], moves: [], deferred: [] })
      if (u.endsWith('/c2/membership/preview')) return other()
      if (u.endsWith('/membership')) return reply(200, { computed: true, guests: [placed(100, 'zw')] })
      return reply(404, {})
    })
    renderWithProviders(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, revalidateOnMount: true, errorRetryCount: 0 }}>
        <MicrosegWriteContext.Provider value>
          <SelectionDialog open connectionId='c1' clusterIds={['c1', 'c2']} policy={draft()} selection={existing} reloadPolicy={reloadPolicy} onClose={onClose} />
        </MicrosegWriteContext.Provider>
      </SWRConfig>,
    )
    expect(await screen.findByText('1 of 2 clusters answered, the counts are partial')).toBeTruthy()
  })
})

describe('group dialog: guests listed without a cluster', () => {
  const legacyGuest: MicrosegSelection = { ...existing, rules: [], guests: [{ connection_id: '', type: 'qemu', vmid: 100, name: 'vm100' }] }
  const answerBoth = () => fetchMock.mockImplementation(async (url: string) => {
    const u = String(url)
    if (u.endsWith('/c1/membership')) return reply(200, { computed: true, guests: [placed(100, 'zw')] })
    if (u.endsWith('/c2/membership')) return reply(200, { computed: true, guests: [placed(100, 'zo')] })
    if (u.includes('/selections')) return reply(200, { version: 4, selection: {} })
    return reply(404, {})
  })
  const openOn = (legacy: string) => renderWithProviders(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, revalidateOnMount: true, errorRetryCount: 0 }}>
      <MicrosegWriteContext.Provider value>
        <SelectionDialog open connectionId='c2' clusterIds={['c1', 'c2']} policy={draft({ legacy_connection_id: legacy })} selection={legacyGuest} reloadPolicy={reloadPolicy} onClose={onClose} />
      </MicrosegWriteContext.Provider>
    </SWRConfig>,
  )

  it('reads them as guests of the policy first cluster, not of the cluster the tab is on, and saves them so', async () => {
    answerBoth()
    openOn('c1')
    // VM 100 of c1 sits in the enforced zone web: a member. VM 100 of c2 sits in a disabled zone.
    const members = await screen.findByTestId('group-members')
    expect(within(members).getByText('1 member')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(calls('/selections/s1')).toHaveLength(1))
    expect(JSON.parse(calls('/selections/s1')[0][1].body).guests).toEqual([{ connection_id: 'c1', type: 'qemu', vmid: 100, name: 'vm100' }])
  })

  it('never saves them on the tab cluster once their cluster left the policy', async () => {
    answerBoth()
    openOn('')
    fireEvent.change(screen.getByRole('textbox', { name: 'Label' }), { target: { value: 'Win' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(calls('/selections/s1')).toHaveLength(1))
    expect(JSON.parse(calls('/selections/s1')[0][1].body).guests).toEqual([])
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import type { MembershipPreview, MicrosegAssignment } from '@/lib/microseg/types'

import AssignmentRuleDialog from './AssignmentRuleDialog'
import { MicrosegWriteContext } from './microsegAccess'
import { policy } from './microsegTestKit'
import { db, web } from './policyTestKit'

const fetchMock = vi.fn()
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) })
const ref = (vmid: number) => ({ node: 'pve1', type: 'qemu' as const, vmid, name: `vm${vmid}` })

const preview = (matches: number, moves: number, to = 'zw'): MembershipPreview => ({
  computed: true,
  matches: Array.from({ length: matches }, (_, i) => ref(i)),
  moves: Array.from({ length: moves }, (_, i) => ({ ref: ref(i), from_zone_id: '', to_zone_id: to })),
  deferred: [],
  self_unknown: false,
})

const previews = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/membership/preview'))

function answer(p: MembershipPreview) {
  fetchMock.mockImplementation(async (url: string) => {
    if (String(url).endsWith('/membership/preview')) return reply(200, p)
    if (String(url).includes('/assignments')) return reply(200, { version: 4, assignment: {} })
    return reply(404, {})
  })
}

const draft = (over = {}) => policy({ zones: [web({ state: 'enforce' }), db()], ...over })
const onClose = vi.fn()
const reloadPolicy = vi.fn(async () => undefined)

function open(over: { assignment?: MicrosegAssignment | null; canWrite?: boolean } = {}) {
  return renderWithProviders(
    <MicrosegWriteContext.Provider value={over.canWrite ?? true}>
      <AssignmentRuleDialog open connectionId='c1' policy={draft()} assignment={over.assignment ?? null} reloadPolicy={reloadPolicy} onClose={onClose} />
    </MicrosegWriteContext.Provider>,
  )
}

const typeValue = (text: string) => fireEvent.change(screen.getByRole('textbox', { name: 'Value of criterion 1' }), { target: { value: text } })

beforeEach(() => {
  fetchMock.mockReset()
  onClose.mockClear()
  reloadPolicy.mockClear()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('assignment rule dialog preview', () => {
  it('warns on one line when ProxCenter own addresses are unknown', async () => {
    const warning = "ProxCenter's own addresses are unknown: check that no rule matches the ProxCenter VM"
    answer({ ...preview(1, 1), self_unknown: true })
    open()
    typeValue('w')
    expect(await screen.findByText(warning)).toBeTruthy()
    cleanup()
    answer(preview(1, 1))
    open()
    typeValue('w')
    expect(await screen.findByText(/1 guest matches/)).toBeTruthy()
    expect(screen.queryByText(warning)).toBeNull()
  })

  it('asks no preview while the criteria are incomplete', async () => {
    answer(preview(0, 0))
    open()
    expect(screen.getByText('Complete the criteria to see the preview.')).toBeTruthy()
    await new Promise(r => setTimeout(r, 600))
    expect(previews()).toHaveLength(0)
  })

  it('asks the orchestrator once, 400 ms after the last keystroke, with the draft of the rule', async () => {
    answer(preview(3, 2))
    open()
    typeValue('w')
    typeValue('we')
    typeValue('web-')
    expect(previews()).toHaveLength(0)
    await waitFor(() => expect(previews()).toHaveLength(1), { timeout: 2000 })
    const [url, init] = previews()[0]
    expect(String(url)).toBe('/api/v1/firewall/microseg/c1/membership/preview')
    expect(JSON.parse(init.body)).toEqual({ match: [{ field: 'name', op: 'starts_with', value: 'web-' }], zone_id: 'zw' })
    expect(await screen.findByText('3 guests match, 2 change zone')).toBeTruthy()
  })

  it('names the rule being edited, so the preview replaces it instead of adding one', async () => {
    answer(preview(1, 0))
    open({ assignment: { id: 'r1', policy_id: 'p1', position: 2, zone_id: 'zd', match: [{ field: 'tag', op: 'equals', value: 'prod' }], comment: '' } })
    await waitFor(() => expect(previews()).toHaveLength(1), { timeout: 2000 })
    expect(JSON.parse(previews()[0][1].body)).toEqual({ match: [{ field: 'tag', op: 'equals', value: 'prod' }], zone_id: 'zd', assignment_id: 'r1', position: 2 })
  })

  it('warns at 21 guests entering a zone that is enforced, not at 20', async () => {
    answer(preview(21, 21))
    const first = open()
    typeValue('web-')
    expect(await screen.findByText(/21 guests enter the zone web, which is enforced/, undefined, { timeout: 2000 })).toBeTruthy()
    first.unmount()

    fetchMock.mockReset()
    answer(preview(20, 20))
    open()
    typeValue('web-')
    expect(await screen.findByText('20 guests match, 20 change zone', undefined, { timeout: 2000 })).toBeTruthy()
    expect(screen.queryByText(/which is enforced/)).toBeNull()
  })

  it('does not warn for a zone that is not enforced', async () => {
    answer(preview(30, 30, 'zd'))
    open()
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Zone' }))
    fireEvent.click(within(screen.getByRole('listbox')).getByText('db'))
    typeValue('db-')
    expect(await screen.findByText('30 guests match, 30 change zone', undefined, { timeout: 2000 })).toBeTruthy()
    expect(screen.queryByText(/which is enforced/)).toBeNull()
  })
})

describe('assignment rule dialog save', () => {
  it('saves the rule with the version of the draft, then reloads and closes', async () => {
    answer(preview(1, 1))
    open()
    typeValue('web-')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    const save = fetchMock.mock.calls.find(([url, init]) => String(url).endsWith('/assignments') && init?.method === 'POST')!
    expect(JSON.parse(save[1].body)).toEqual({ version: 3, zone_id: 'zw', match: [{ field: 'name', op: 'starts_with', value: 'web-' }], comment: '' })
    expect(reloadPolicy).toHaveBeenCalled()
  })

  it('keeps Save disabled until the criteria are valid, and says why a regular expression is refused', () => {
    open()
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Operator of criterion 1' }))
    fireEvent.click(within(screen.getByRole('listbox')).getByText('matches (regex)'))
    typeValue('(web')
    expect(screen.getByText('This regular expression is not valid.')).toBeTruthy()
    expect(save.disabled).toBe(true)
    typeValue('^web-[0-9]+$')
    expect(screen.queryByText('This regular expression is not valid.')).toBeNull()
    expect(save.disabled).toBe(false)
  })

  it('has no Save button without the right to write', () => {
    open({ canWrite: false })
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
    expect(screen.getByText('Read-only: you need node management rights')).toBeTruthy()
  })
})

describe('assignment rule dialog on a shared policy', () => {
  it('asks every cluster and adds up their matches, moves and the enforced-zone warning', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url)
      if (u.endsWith('/c1/membership/preview')) return reply(200, preview(12, 12))
      if (u.endsWith('/c2/membership/preview')) return reply(200, preview(10, 10))
      return reply(404, {})
    })
    renderWithProviders(
      <MicrosegWriteContext.Provider value>
        <AssignmentRuleDialog open connectionId='c1' clusterIds={['c1', 'c2']} policy={draft()} assignment={null} reloadPolicy={reloadPolicy} onClose={onClose} />
      </MicrosegWriteContext.Provider>,
    )
    typeValue('w')
    expect(await screen.findByText('22 guests match, 22 change zone')).toBeTruthy()
    expect(previews()).toHaveLength(2)
    expect(screen.getByText(/22 guests enter the zone web/)).toBeTruthy()
  })

  it.each([
    ['rejected', () => reply(500, {})],
    ['not computed', () => reply(200, { computed: false, matches: [], moves: [], deferred: [] })],
  ])('says the counts are partial when a cluster is %s', async (_name, other) => {
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url)
      if (u.endsWith('/c1/membership/preview')) return reply(200, preview(3, 3))
      if (u.endsWith('/c2/membership/preview')) return other()
      return reply(404, {})
    })
    renderWithProviders(
      <MicrosegWriteContext.Provider value>
        <AssignmentRuleDialog open connectionId='c1' clusterIds={['c1', 'c2']} policy={draft()} assignment={null} reloadPolicy={reloadPolicy} onClose={onClose} />
      </MicrosegWriteContext.Provider>,
    )
    typeValue('w')
    expect(await screen.findByText('1 of 2 clusters answered, the counts are partial')).toBeTruthy()
    expect(screen.getByText('3 guests match, 3 change zone')).toBeTruthy()
  })
})

describe('assignment rule dialog: the guests of the preview', () => {
  const named = (vmid: number, name: string, node = 'pve1') => ({ node, type: 'qemu' as const, vmid, name })

  it('lists the guests the rule places, by name, and from which zone those that change zone come', async () => {
    answer({
      computed: true,
      matches: [named(12, 'web-2'), named(11, 'web-1'), named(13, 'web-3')],
      moves: [{ ref: named(11, 'web-1'), from_zone_id: 'zd', to_zone_id: 'zw' }, { ref: named(13, 'web-3'), from_zone_id: '', to_zone_id: 'zw' }],
      deferred: [],
      self_unknown: false,
    })
    open()
    typeValue('web-')
    const list = await screen.findByTestId('rule-matches')
    expect(within(list).getByText('3 guests match, 2 change zone')).toBeTruthy()
    const lines = within(list).getAllByRole('listitem')
    expect(lines.map(l => l.getAttribute('aria-label'))).toEqual(['web-1', 'web-2', 'web-3'])
    expect(within(lines[0]).getByText('from db')).toBeTruthy()
    expect(within(lines[0]).getByText('11 · pve1')).toBeTruthy()
    expect(within(lines[1]).queryByText(/^from/)).toBeNull()
    expect(within(lines[2]).getByText('from no zone')).toBeTruthy()
    expect(screen.queryByTestId('rule-leaving')).toBeNull()
    // A single cluster: no cluster chip.
    expect(list.querySelector('.MuiChip-root')).toBeNull()
  })

  it('lists the guests an edit takes out of the zone, and those it cannot judge yet', async () => {
    answer({
      computed: true,
      matches: [],
      moves: [{ ref: named(21, 'old-1'), from_zone_id: 'zw', to_zone_id: 'zd' }, { ref: named(22, 'old-2'), from_zone_id: 'zw', to_zone_id: '' }],
      deferred: [named(31, 'new-1')],
      self_unknown: false,
    })
    open()
    typeValue('x')
    const matches = await screen.findByTestId('rule-matches')
    expect(within(matches).getByText('No guest matches these criteria.')).toBeTruthy()
    const leaving = screen.getByTestId('rule-leaving')
    expect(within(leaving).getByText('2 guests leave the zone')).toBeTruthy()
    expect(within(within(leaving).getByRole('listitem', { name: 'old-1' })).getByText('to db')).toBeTruthy()
    expect(within(within(leaving).getByRole('listitem', { name: 'old-2' })).getByText('to no zone')).toBeTruthy()
    expect(within(screen.getByTestId('rule-deferred')).getByRole('listitem', { name: 'new-1' })).toBeTruthy()
  })

  it('names the cluster of each guest on a shared policy', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url)
      if (u.endsWith('/c1/membership/preview')) return reply(200, { computed: true, matches: [named(11, 'web-1')], moves: [], deferred: [], self_unknown: false })
      if (u.endsWith('/c2/membership/preview')) return reply(200, { computed: true, matches: [named(11, 'web-dr', 'pve1-dr')], moves: [], deferred: [], self_unknown: false })
      return reply(404, {})
    })
    renderWithProviders(
      <MicrosegWriteContext.Provider value>
        <AssignmentRuleDialog open connectionId='c1' clusterIds={['c1', 'c2']} clusterName={id => (id === 'c1' ? 'PVE-PROD' : 'PVE-DR')} policy={draft()} assignment={null} reloadPolicy={reloadPolicy} onClose={onClose} />
      </MicrosegWriteContext.Provider>,
    )
    typeValue('web')
    const list = await screen.findByTestId('rule-matches')
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(2))
    expect(within(within(list).getByRole('listitem', { name: 'web-1' })).getByText('PVE-PROD')).toBeTruthy()
    expect(within(within(list).getByRole('listitem', { name: 'web-dr' })).getByText('PVE-DR')).toBeTruthy()
  })
})

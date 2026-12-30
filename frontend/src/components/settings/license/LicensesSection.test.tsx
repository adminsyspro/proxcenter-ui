import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { createTranslator } from 'next-intl'
import enMessages from '@/messages/en.json'
import { fireEvent, renderWithProviders, screen, within } from '@/__tests__/setup/renderWithProviders'

import LicensesSection, { type LicenseSectionRow } from './LicensesSection'

afterEach(() => cleanup())

const t = createTranslator({ locale: 'en', messages: enMessages as any }) as any

function optionRow(over: Partial<LicenseSectionRow>): LicenseSectionRow {
  return {
    rowId: 'r1', licenseId: 'lic-1', role: 'option', edition: '', licensedTo: 'ACME', usedNodes: 0, maxNodes: 0,
    unlimited: false, expiresAt: '2027-01-01T00:00:00Z', clusterUuid: null, connectionIds: [], state: 'active',
    exceeded: false, capabilities: ['kubernetes'], quantities: { kubernetes: 20 }, ...over,
  }
}

type Usage = Pick<Parameters<typeof LicensesSection>[0], 'k8sUsage' | 'vdiUsage'>
const opened = vi.fn()

function renderRows(rows: LicenseSectionRow[], usage: Usage = {}) {
  opened.mockClear()
  return renderWithProviders(
    <LicensesSection rows={rows} held={new Map()} t={t} locale='en' connName={{}} canImport={false} perTenant={[]}
      onImport={vi.fn()} onEditMapping={vi.fn()} onRemove={vi.fn()} onDeactivate={vi.fn()} onOpen={opened} {...usage} />,
  )
}
const line = (text: string) => screen.getByText(text).closest('tr')!

describe('LicensesSection, the K8S add-on row', () => {
  const k8sUsage = { used: 12, licensed: 20 }
  it('shows the nodes in use out of those licensed, and opens their detail', () => {
    renderRows([optionRow({})], { k8sUsage })
    fireEvent.click(line('ProxCenter Kubernetes'))
    expect(screen.getByText('12 / 20 nodes')).toBeTruthy()
    expect(opened).toHaveBeenCalledWith(expect.objectContaining({ kind: 'kubernetes', scope: '', name: 'ProxCenter Kubernetes', subtitle: 'Option · valid until 1/1/27' }))
  })
  it('shows the nodes licensed alone while the usage is unknown', () => {
    renderRows([optionRow({ quantities: { kubernetes: 1 } })])
    expect(screen.getByText('1 node licensed')).toBeTruthy()
  })
  it('keeps a dash for another add-on, which opens nothing', () => {
    renderRows([optionRow({ capabilities: ['control_plane_ha'], quantities: {} })], { k8sUsage })
    expect(screen.queryByText(/nodes/)).toBeNull()
    fireEvent.click(line('ProxCenter HA'))
    expect(opened).not.toHaveBeenCalled()
  })
  it('shows the nodes in use only on the active key of a series, a dash on a key replaced or not active', () => {
    renderRows([
      optionRow({ rowId: 'old', licenseId: 'k-old', series: 's1', issuedAt: '2026-01-01T00:00:00Z', quantities: { kubernetes: 10 } }),
      optionRow({ rowId: 'new', licenseId: 'k-new', series: 's1', issuedAt: '2026-06-01T00:00:00Z', quantities: { kubernetes: 20 } }),
      optionRow({ rowId: 'exp', licenseId: 'k-exp', series: 's2', state: 'expired', quantities: { kubernetes: 5 } }),
    ], { k8sUsage })
    expect(screen.getAllByText('12 / 20 nodes')).toHaveLength(1)
    expect(screen.getAllByText('-').length).toBeGreaterThanOrEqual(2)
  })
  it('shows the total of two keys of different series on both', () => {
    renderRows([
      optionRow({ rowId: 'a', licenseId: 'k-a', series: 's1', quantities: { kubernetes: 10 } }),
      optionRow({ rowId: 'b', licenseId: 'k-b', series: 's2', quantities: { kubernetes: 10 } }),
    ], { k8sUsage })
    expect(screen.getAllByText('12 / 20 nodes')).toHaveLength(2)
  })
})

describe('LicensesSection, the VDI row', () => {
  const vdi = (over: Partial<LicenseSectionRow> = {}) => optionRow({ capabilities: ['vdi'], quantities: { vdi: 50 }, ...over })
  it('shows the users connected, opens with the keyboard, and not from its buttons', () => {
    renderRows([vdi()], { vdiUsage: { used: 43, licensed: 50 } })
    expect(screen.getByText('43 / 50 users')).toBeTruthy()
    fireEvent.click(within(line('ProxCenter VDI')).getByRole('button', { name: /Remove/ }))
    expect(opened).not.toHaveBeenCalled()
    fireEvent.keyDown(line('ProxCenter VDI'), { key: 'Enter' })
    expect(opened).toHaveBeenCalledWith(expect.objectContaining({ kind: 'vdi' }))
  })
  it('says that the key carries no quantity', () => {
    renderRows([vdi({ quantities: {} })], { vdiUsage: { used: 2, licensed: null } })
    expect(line('ProxCenter VDI').textContent).toContain('2 users, quantity missing')
  })
  it('counts on an ended key as long as none runs', () => {
    const { unmount } = renderRows([vdi({ state: 'expired' })], { vdiUsage: { used: 2, licensed: 50 } })
    expect(screen.getByText('2 / 50 users')).toBeTruthy()
    unmount()
    renderRows([vdi({ state: 'expired', series: 'old' }), vdi({ rowId: 'r2', licenseId: 'l2', series: 'new' })], { vdiUsage: { used: 2, licensed: 50 } })
    expect(screen.getAllByText('2 / 50 users')).toHaveLength(1)
  })
})

describe('LicensesSection, the Proxmox licences', () => {
  it('opens each with its own history', () => {
    renderRows([
      optionRow({ rowId: 'primary', role: 'primary', edition: 'enterprise', capabilities: [], usedNodes: 7, maxNodes: 8 }),
      optionRow({ rowId: 'i', role: 'import', edition: 'enterprise', capabilities: [], licenseId: 'msp-26', series: 'msp', usedNodes: 1, unlimited: true }),
    ])
    fireEvent.click(line('7 / 8 nodes'))
    fireEvent.click(line('1 node, unlimited'))
    expect(opened.mock.calls.map(([target]) => target.scope)).toEqual(['primary', 'msp'])
  })
})

describe('LicensesSection, the mark of a license', () => {
  const mark = (over: Partial<LicenseSectionRow>) => {
    const { container, unmount } = renderRows([optionRow(over)])
    const box = container.querySelector('tbody td i, tbody td img')!
    const found = box.tagName === 'IMG' ? box.getAttribute('src') : box.className
    unmount()
    return found
  }
  it('draws the logo of the nodes it counts, or the icon of its add-on', () => {
    expect(mark({ role: 'primary', edition: 'enterprise', capabilities: [] })).toMatch(/^\/images\/proxmox-logo(-dark)?\.svg$/)
    expect(mark({ role: 'import', edition: 'enterprise', capabilities: [] })).toMatch(/proxmox-logo/)
    expect(mark({ capabilities: ['kubernetes'] })).toBe('/images/kubernetes-logo.svg')
    expect(mark({ capabilities: ['control_plane_ha'] })).toBe('ri-shield-check-line')
    expect(mark({ capabilities: ['api_access'] })).toBe('ri-code-box-line')
    expect(mark({ capabilities: ['vdi'] })).toBe('ri-computer-line')
  })
  it('keeps the puzzle for a key of several add-ons, or of one it does not know', () => {
    for (const capabilities of [['api_access', 'vdi'], ['something_new'], ['api_access', 'something_new'], []]) expect(mark({ capabilities })).toBe('ri-puzzle-line')
  })
})

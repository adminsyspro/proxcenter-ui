import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { createTranslator } from 'next-intl'
import enMessages from '@/messages/en.json'
import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'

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

function renderRows(rows: LicenseSectionRow[], k8sNodesInUse?: number | null) {
  return renderWithProviders(
    <LicensesSection rows={rows} held={new Map()} t={t} locale='en' connName={{}} canImport={false} perTenant={[]}
      onImport={vi.fn()} onEditMapping={vi.fn()} onRemove={vi.fn()} onDeactivate={vi.fn()} k8sNodesInUse={k8sNodesInUse} />,
  )
}

describe('LicensesSection, the K8S add-on row', () => {
  it('shows the nodes licensed by the key and the nodes in use', () => {
    renderRows([optionRow({})], 12)
    expect(screen.getByText('ProxCenter Kubernetes')).toBeTruthy()
    expect(screen.getByText('20 nodes licensed, 12 in use')).toBeTruthy()
  })
  it('shows the nodes licensed alone while the usage is unknown', () => {
    renderRows([optionRow({ quantities: { kubernetes: 1 } })], null)
    expect(screen.getByText('1 node licensed')).toBeTruthy()
  })
  it('keeps a dash for another add-on', () => {
    renderRows([optionRow({ capabilities: ['control_plane_ha'], quantities: {} })], 12)
    expect(screen.queryByText(/nodes licensed/)).toBeNull()
  })
  it('shows the nodes in use only on the active key of a series, a dash on a key replaced or not active', () => {
    renderRows([
      optionRow({ rowId: 'old', licenseId: 'k-old', series: 's1', issuedAt: '2026-01-01T00:00:00Z', quantities: { kubernetes: 10 } }),
      optionRow({ rowId: 'new', licenseId: 'k-new', series: 's1', issuedAt: '2026-06-01T00:00:00Z', quantities: { kubernetes: 20 } }),
      optionRow({ rowId: 'exp', licenseId: 'k-exp', series: 's2', state: 'expired', quantities: { kubernetes: 5 } }),
    ], 12)
    expect(screen.getByText('20 nodes licensed, 12 in use')).toBeTruthy()
    expect(screen.queryByText(/10 nodes licensed/)).toBeNull()
    expect(screen.queryByText(/5 nodes licensed/)).toBeNull()
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(2)
  })
  it('two keys of different series both count and both show their nodes', () => {
    renderRows([
      optionRow({ rowId: 'a', licenseId: 'k-a', series: 's1', quantities: { kubernetes: 10 } }),
      optionRow({ rowId: 'b', licenseId: 'k-b', series: 's2', quantities: { kubernetes: 5 } }),
    ], 12)
    expect(screen.getByText('10 nodes licensed, 12 in use')).toBeTruthy()
    expect(screen.getByText('5 nodes licensed, 12 in use')).toBeTruthy()
  })
})


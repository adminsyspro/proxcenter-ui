import { cleanup, screen, within } from '@testing-library/react'
import { useTranslations } from 'next-intl'
import { afterEach, describe, expect, it } from 'vitest'

import { renderWithProviders } from '@/__tests__/setup/renderWithProviders'

import type { ColdSourceReach, ColdSourceReachState } from './ColdSourceReachability'
import { MigrationChecksPanel, coldSourceRow, guestSpaceRow, type CheckRow } from './MigrationChecks'

const up = { host: '10.42.0.22', port: 443, resolved: true, open: true }
const down = { host: 'vc-proxy.example.com', port: 8443, resolved: true, open: false }
const unresolved = { host: 'nope.example.com', port: 443, resolved: false, open: false }
const done = (reach: ColdSourceReach): ColdSourceReachState => ({ key: 'k', loading: false, reach })

function Panel({ build }: { build: (t: ReturnType<typeof useTranslations>) => Array<CheckRow | null> }) {
  return <MigrationChecksPanel rows={build(useTranslations())} />
}
const show = (build: (t: ReturnType<typeof useTranslations>) => Array<CheckRow | null>) => { cleanup(); return renderWithProviders(<Panel build={build} />) }
const source = (state: ColdSourceReachState | null) => show(t => [coldSourceRow(t, state, 'pve3')])
const space = (freeMb: number, room: 'low' | 'unsure' | 'enough', warm = false) =>
  show(t => [guestSpaceRow(t, { system: { drive: room === 'unsure' ? '/' : 'C:', freeMb, neededMb: 100, room }, unknownDrive: null, warm })])

describe('MigrationChecksPanel', () => {
  afterEach(() => cleanup())

  it('is one panel with a line per check, coloured by the worst of them, and nothing without a check', () => {
    const row = (testId: string, state: CheckRow['state']): CheckRow => ({ testId, state, label: testId, detail: 'x' })
    const { container } = show(() => [row('a', 'ok'), null, row('b', 'warning')])
    expect(container.querySelectorAll('.MuiAlert-root')).toHaveLength(1)
    expect(screen.getByTestId('mig-checks').className).toContain('Warning')
    show(() => [row('a', 'ok'), row('b', 'warning'), row('c', 'error')])
    expect(screen.getByTestId('mig-checks').className).toContain('Error')
    show(() => [row('a', 'ok'), row('b', 'checking')])
    expect(screen.getByTestId('mig-checks').className).toContain('Info')
    show(() => [row('a', 'ok')])
    expect(screen.getByTestId('mig-checks').className).toContain('Success')
    show(() => [null])
    expect(screen.queryByTestId('mig-checks')).toBeNull()
  })

  it('shows the source check in flight, then the reachable address', () => {
    source({ key: 'k', loading: true, reach: null })
    expect(screen.getByTestId('mig-cold-source-checking')).toBeInTheDocument()
    source(done({ status: 'ok', node: 'pve3', endpoints: [up] }))
    expect(screen.getByTestId('mig-cold-source-ok').textContent).toContain('10.42.0.22:443')
  })

  it('names only the addresses down, an unresolved name as such, and keeps the way out in sight', () => {
    source(done({ status: 'blocked', node: 'pve3', endpoints: [up, down, unresolved] }))
    const text = screen.getByTestId('mig-cold-source-blocked').textContent || ''
    expect(text).toContain('vc-proxy.example.com:8443')
    expect(text).toContain('nope.example.com (name not resolved on the node)')
    expect(text).not.toContain('10.42.0.22')
    expect(text).toContain('not from ProxCenter')
  })

  it('keeps the raw error of a source check that could not run in the tooltip, and has no line when skipped', () => {
    source(done({ status: 'error', node: 'pve3', error: 'ExportVm failed: busy' }))
    const line = screen.getByTestId('mig-cold-source-error')
    expect(line.textContent).not.toContain('busy')
    expect(within(line).getByLabelText(/ExportVm failed: busy/)).toBeInTheDocument()
    source(done({ status: 'skipped', reason: 'poweredOn' }))
    expect(screen.queryByTestId('mig-checks')).toBeNull()
    source(null)
    expect(screen.queryByTestId('mig-checks')).toBeNull()
  })

  it('says the room left inside the guest in a few words, the rest in the tooltip', () => {
    space(20.7, 'low')
    const line = screen.getByTestId('mig-guest-space')
    expect(line.textContent).toContain('20 MB')
    expect(line.textContent).toContain('shut it down')
    expect(line.dataset.state).toBe('error')
    space(20.7, 'low', true)
    expect(screen.getByTestId('mig-guest-space').dataset.state).toBe('warning')
    expect(screen.getByLabelText(/before the cutover/)).toBeInTheDocument()
    space(5, 'unsure')
    expect(screen.getByTestId('mig-guest-space').dataset.state).toBe('warning')
    expect(screen.getByLabelText(/reserved for root/)).toBeInTheDocument()
    space(9000, 'enough')
    expect(screen.queryByTestId('mig-guest-space')).toBeNull()
  })
})

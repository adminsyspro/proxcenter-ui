/**
 * roadmap#285: Active Directory often has no email for somebody. The name stands in for
 * it wherever the administrator sees a person, and nothing changes for the others.
 */
import { cleanup } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithProviders, screen, within } from '@/__tests__/setup/renderWithProviders'

import DesktopsTable from './DesktopsTable'
import EntitlementsList from './EntitlementsList'
import { RecentSessions } from './overview/Panels'
import SessionDialog from './SessionDialog'
import SessionsTable from './SessionsTable'
import { vdiUserLabel, vdiUserLine, vdiUserTitle, type VdiDesktopRow, type VdiEntitlementRow, type VdiOptions, type VdiSessionRow } from './types'

const swr = vi.hoisted(() => ({ answer: undefined as unknown }))
vi.mock('@/hooks/useSWRFetch', () => ({ useSWRFetch: () => ({ data: swr.answer, error: undefined, mutate: vi.fn() }) }))

afterEach(() => { cleanup(); swr.answer = undefined })

const BOB = { email: '', displayName: 'Bob Durand', realmName: 'corp', realmKind: 'ldap' as const }
const ALICE = { email: 'alice@x.test', displayName: 'Alice', realmName: 'corp', realmKind: 'ldap' as const }
const USERS: VdiOptions['vdiUsers'] = [{ id: 'bob', ...BOB }, { id: 'bob2', ...BOB, realmName: 'lab' }, { id: 'alice', ...ALICE }]
const SESSION: VdiSessionRow = {
  id: 's1', desktopId: 'd1', desktopName: 'vdi-1', vmid: 121, poolId: 'p1', poolName: 'sales', vdiUserId: 'bob', vdiUserEmail: '', vdiUserName: 'Bob Durand', vdiUserRealm: 'corp', vdiUserRealmKind: 'ldap',
  protocol: 'rdp', clientIp: null, startedAt: '2026-12-01T10:00:00Z', endedAt: null, closeReason: null,
}
const DESKTOP: VdiDesktopRow = {
  id: 'd1', poolId: 'p1', vmid: 121, node: 'pve1', name: 'vdi-1', state: 'assigned', power: 'running', assignedVdiUserId: 'bob',
  assignedVdiUser: { email: '', name: 'Bob Durand', realmName: 'corp', realmKind: 'ldap' }, lastSessionEndAt: null, error: null, createdAt: '', rdpReady: true,
}

describe('somebody without an email', () => {
  it('goes by the name, with the realm to tell two of them apart', () => {
    expect(USERS.map(vdiUserLabel)).toEqual(['Bob Durand (LDAP) · corp', 'Bob Durand (LDAP) · lab', 'alice@x.test (LDAP)'])
    expect(USERS.map(vdiUserLine)).toEqual(['Bob Durand (LDAP) · corp', 'Bob Durand (LDAP) · lab', 'alice@x.test (LDAP) · corp'])
    // The name is not said twice.
    expect(USERS.map(vdiUserTitle)).toEqual(['Bob Durand (LDAP) · corp', 'Bob Durand (LDAP) · lab', 'Alice · alice@x.test (LDAP) · corp'])
    expect(vdiUserLabel({ email: '', displayName: null, realmKind: 'ldap' })).toBe('- (LDAP)')
  })

  it('is named among those who can be given a right, and in the rights', async () => {
    const right = (id: string, over: Partial<VdiEntitlementRow>): VdiEntitlementRow =>
      ({ id, vdiUserId: null, vdiUserEmail: null, vdiUserName: null, realmId: null, realmName: 'corp', realmKind: 'ldap', groupRef: null, createdAt: '', ...over })
    renderWithProviders(
      <EntitlementsList
        name='sales' empty='none' vdiUsers={USERS} realms={[]} groupsByRealm={{}} onAdd={vi.fn()} onRemove={vi.fn()}
        entitlements={[right('e1', { vdiUserId: 'bob', vdiUserEmail: '', vdiUserName: 'Bob Durand' }), right('e2', { realmId: 'r1', groupRef: 'CN=Sales' })]}
      />,
    )
    expect(within(screen.getByTestId('vdi-entitlement-e1')).getByText('Bob Durand (LDAP)')).toBeTruthy()
    expect(within(screen.getByTestId('vdi-entitlement-e2')).getByText('CN=Sales')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    const form = within(await screen.findByRole('dialog'))
    fireEvent.mouseDown(form.getByRole('combobox'))
    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(['Bob Durand (LDAP) · corp', 'Bob Durand (LDAP) · lab', 'alice@x.test (LDAP)'])
  })

  it('is named on the desktop, and among those a desktop can be given to', async () => {
    const free: VdiDesktopRow = { ...DESKTOP, id: 'd2', state: 'ready', assignedVdiUserId: null, assignedVdiUser: null }
    renderWithProviders(<DesktopsTable desktops={[DESKTOP, free]} vdiUsers={USERS} onAction={vi.fn()} rdp onChanged={vi.fn()} />)
    expect(within(screen.getByTestId('vdi-desktop-d1')).getByLabelText('Bob Durand (LDAP) · corp').textContent).toBe('Bob Durand (LDAP) · corp')
    fireEvent.click(within(screen.getByTestId('vdi-desktop-d2')).getByRole('button', { name: 'Assign' }))
    fireEvent.mouseDown(within(await screen.findByRole('dialog')).getByRole('combobox'))
    expect(screen.getAllByRole('option').map(o => o.textContent)).toContain('Bob Durand (LDAP) · lab')
  })

  it('is named in the sessions, in the overview too', () => {
    renderWithProviders(<SessionsTable sessions={[SESSION]} total={1} page={1} pageSize={20} onPage={vi.fn()} onPageSize={vi.fn()} />)
    expect(screen.getByLabelText('Bob Durand (LDAP) · corp')).toBeTruthy()
    cleanup()
    renderWithProviders(<RecentSessions sessions={[{ ...SESSION, durationSeconds: 5 }]} showPortal={false} />)
    expect(screen.getByLabelText('Bob Durand (LDAP) · corp')).toBeTruthy()
  })

  it('is named once in the detail of a session', () => {
    swr.answer = { data: {
      session: { ...SESSION, lastSeenAt: '', durationSeconds: 5 }, desktop: { id: 'd1', name: 'vdi-1', vmid: 121, node: 'pve1', poolId: 'p1', poolName: 'sales', power: 'running' },
      user: BOB, portal: null, client: { ip: null, userAgent: null, browser: null }, timeline: [],
    } }
    renderWithProviders(<SessionDialog sessionId='s1' onClose={vi.fn()} onViewDesktop={vi.fn()} />)
    expect(screen.getAllByText(/Bob Durand/).map(e => e.textContent)).toEqual(['Bob Durand (LDAP) · corp'])
  })
})

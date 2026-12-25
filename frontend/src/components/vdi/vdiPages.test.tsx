/**
 * roadmap#285: the VDI admin page wires the presentational components to the
 * API. The SWR hook is replaced by fixed answers; fetch is spied.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'

const answers: Record<string, unknown> = {}
const failing = new Set<string>()
const mutate = vi.fn(async () => undefined)
const urls = new Set<string>()
vi.mock('@/hooks/useSWRFetch', () => ({
  useSWRFetch: (url: string | null) => {
    if (url) urls.add(url)
    return { data: url ? answers[url.split('?')[0]] : undefined, error: url && failing.has(url.split('?')[0]) ? new Error('boom') : undefined, mutate }
  },
}))
vi.mock('@/contexts/PageTitleContext', () => ({ usePageTitle: () => ({ setPageInfo: vi.fn() }) }))

const tenant = vi.hoisted(() => ({ isProvider: true }))
vi.mock('@/contexts/TenantContext', () => ({
  useTenant: () => ({ isProvider: tenant.isProvider, currentTenant: { id: tenant.isProvider ? 'default' : 'msp', name: 'T' }, availableTenants: [] }),
}))

import VdiAdmin from './VdiAdmin'

const POOL = {
  id: 'p1', name: 'sales', connectionId: 'c1', vdcId: null, templateVmid: 28600, templateNode: 'pve1', namePattern: 'vdi-sales-{n}',
  minSize: 1, maxSize: 3, spareCount: 1, maxConcurrentPerNode: 2, targetNode: null, protocols: ['novnc'], desktopNetworks: [], enabled: true, lastError: null, deletingAt: null,
  counts: { total: 1, ready: 1, assigned: 0, inUse: 0, provisioning: 0, prepared: 0, error: 0, deleting: 0 },
}

let fetchSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  for (const k of Object.keys(answers)) delete answers[k]
  failing.clear()
  urls.clear()
  mutate.mockClear()
  tenant.isProvider = true
  fetchSpy = vi.fn(async () => new Response(JSON.stringify({ data: {} }), { status: 200 }))
  vi.stubGlobal('fetch', fetchSpy)
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('VdiAdmin', () => {
  beforeEach(() => {
    answers['/api/v1/vdi/overview'] = { data: { desktops: { provisioning: 0, ready: 1, assigned: 0, in_use: 0, deleting: 0, error: 0 }, sessions24h: [], peakSessions24h: 0, usersByKind: { ldap: 0, oidc: 0 }, nodes: [], openSessions: 0, vdiUsers: 0, portals: null, resources: null, pools: [{ id: 'p1', name: 'sales', templateName: null, connectionName: 'PVE-PROD', byState: { provisioning: 0, ready: 1, assigned: 0, in_use: 0, deleting: 0, error: 0 }, enabled: true, maxSize: 3, ready: 1, held: 0, total: 1, lastError: null }], alerts: [], recentSessions: [] } }
    answers['/api/v1/vdi/pools'] = { data: [POOL] }
    answers['/api/v1/vdi/options'] = { data: { connections: [{ id: 'c1', name: 'PVE-PROD' }], vdcs: [], templates: [{ connectionId: 'c1', vdcId: null, vmid: 28600, node: 'pve1', name: 'tpl' }], vdiUsers: [{ id: 'alice', email: 'alice@x.test', displayName: null, realmName: 'corp', realmKind: 'ldap' }], realms: [{ id: 'r1', name: 'corp', kind: 'ldap' }], groupsByRealm: { r1: [] } } }
    answers['/api/v1/vdi/pools/p1/desktops'] = { data: [{ id: 'd1', poolId: 'p1', vmid: 121, node: 'pve1', name: 'vdi-sales-1', state: 'ready', power: 'stopped', assignedUserId: null, assignedUser: null, lastSessionEndAt: null, error: null, createdAt: '' }] }
    answers['/api/v1/vdi/pools/p1/entitlements'] = { data: [] }
    answers['/api/v1/vdi/sessions'] = { data: [], total: 0 }
  })

  it('opens on the overview tab, first of the tabs, each with its icon', () => {
    renderWithProviders(<VdiAdmin />)
    const tabs = screen.getAllByRole('tab')
    expect(tabs[0].textContent).toContain('Overview')
    expect(tabs[0].getAttribute('aria-selected')).toBe('true')
    expect(screen.getByTestId('vdi-overview')).toBeTruthy()
    const icons = tabs.map(tb => tb.querySelector('i')?.className.split(' ').find(c => c.startsWith('ri-')))
    expect(icons).toEqual(['ri-dashboard-3-line', 'ri-stack-line', 'ri-computer-line', 'ri-shield-user-line', 'ri-history-line', 'ri-team-line', 'ri-door-open-line'])
  })

  it('opens the session panel from a row of the sessions tab and goes to the desktops of its pool', async () => {
    answers['/api/v1/vdi/sessions'] = { data: [{ id: 's1', desktopId: 'd1', desktopName: 'vdi-sales-1', vmid: 121, poolId: 'p1', poolName: 'sales', vdiUserId: 'alice', vdiUserEmail: 'alice@x.test', vdiUserName: null, protocol: 'novnc', clientIp: null, startedAt: '2026-12-01T10:00:00Z', endedAt: null, closeReason: null }], total: 1 }
    answers['/api/v1/vdi/sessions/s1'] = { data: { session: { id: 's1', desktopId: 'd1', desktopName: 'vdi-sales-1', vmid: 121, poolId: 'p1', poolName: 'sales', vdiUserId: 'alice', vdiUserEmail: 'alice@x.test', vdiUserName: null, protocol: 'novnc', clientIp: null, startedAt: '2026-12-01T10:00:00Z', endedAt: null, closeReason: null, lastSeenAt: '2026-12-01T10:00:00Z', durationSeconds: 5 }, desktop: { id: 'd1', name: 'vdi-sales-1', vmid: 121, node: 'pve1', poolId: 'p1', poolName: 'sales', power: 'running' }, user: { email: 'alice@x.test', displayName: null, realmName: 'corp', realmKind: 'ldap' }, portal: null, client: { ip: null, userAgent: null, browser: null }, timeline: [] } }
    renderWithProviders(<VdiAdmin />)
    fireEvent.click(screen.getByRole('tab', { name: 'Sessions' }))
    fireEvent.click(screen.getByTestId('vdi-session-s1'))
    expect(screen.getByTestId('vdi-session-dialog')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'View desktop' }))
    // The modal hides the page behind it while it fades out.
    expect(screen.getByRole('tab', { name: 'Desktops', hidden: true }).getAttribute('aria-selected')).toBe('true')
    await waitFor(() => expect(screen.queryByTestId('vdi-session-dialog')).toBeNull())
  })

  it('opens the desktops of a pool from its row in the overview, and the open sessions from the sessions tile', async () => {
    answers['/api/v1/vdi/pools'] = { data: [POOL, { ...POOL, id: 'p2', name: 'dev' }] }
    answers['/api/v1/vdi/pools/p2/desktops'] = { data: [{ id: 'd9', poolId: 'p2', vmid: 130, node: 'pve1', name: 'vdi-dev-1', state: 'ready', power: 'stopped', assignedVdiUserId: null, assignedVdiUser: null, lastSessionEndAt: null, error: null, createdAt: '' }] }
    const ov = (answers['/api/v1/vdi/overview'] as any).data
    ov.pools = [...ov.pools, { ...ov.pools[0], id: 'p2', name: 'dev' }]
    renderWithProviders(<VdiAdmin />)
    fireEvent.click(screen.getByTestId('vdi-tile-sessions'))
    expect(screen.getByRole('tab', { name: 'Sessions' }).getAttribute('aria-selected')).toBe('true')
    expect((screen.getByLabelText('Open only') as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByRole('tab', { name: 'Overview' }))
    fireEvent.click(screen.getByTestId('vdi-overview-pool-p2'))
    expect(screen.getByRole('tab', { name: 'Desktops' }).getAttribute('aria-selected')).toBe('true')
    expect(await screen.findByText('vdi-dev-1')).toBeTruthy()
  })

  it('says the overview could not be loaded instead of spinning forever', () => {
    delete answers['/api/v1/vdi/overview']
    failing.add('/api/v1/vdi/overview')
    renderWithProviders(<VdiAdmin />)
    expect(screen.getByTestId('vdi-overview-error').textContent).toContain('The overview could not be loaded.')
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('waits for the pools instead of saying there is none', () => {
    delete answers['/api/v1/vdi/pools']
    renderWithProviders(<VdiAdmin />)
    fireEvent.click(screen.getByRole('tab', { name: 'Pools' }))
    expect(screen.getByRole('progressbar')).toBeTruthy()
    expect(screen.queryByText('No pool yet')).toBeNull()
  })

  it('creates a pool from the dialog', async () => {
    renderWithProviders(<VdiAdmin />)
    fireEvent.click(screen.getByRole('tab', { name: 'Pools' }))
    expect(screen.getByText('sales')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'New pool' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'dev' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith('/api/v1/vdi/pools', expect.objectContaining({ method: 'POST' })))
    expect(JSON.parse((fetchSpy.mock.calls[0][1] as any).body)).toMatchObject({ name: 'dev', connectionId: 'c1', templateVmid: 28600 })
  })

  it('says after a save that the networks of the pool overlap the sources of a portal, until the next save', async () => {
    renderWithProviders(<VdiAdmin />)
    fireEvent.click(screen.getByRole('tab', { name: 'Pools' }))
    const saveFrom = async (warnings: string[]) => {
      fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ data: { id: 'p1', warnings } }), { status: 200 }))
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    }
    await saveFrom(['overlaps_portal_sources'])
    expect(screen.getByText(/overlap the allowed sources of a portal/)).toBeTruthy()
    await saveFrom([])
    expect(screen.queryByText(/overlap the allowed sources of a portal/)).toBeNull()
  })

  it('walks through the desktops, entitlements and sessions tabs', async () => {
    renderWithProviders(<VdiAdmin />)
    fireEvent.click(screen.getByRole('tab', { name: 'Desktops' }))
    expect(await screen.findByText('vdi-sales-1')).toBeTruthy()
    fireEvent.click(within(screen.getByTestId('vdi-desktop-d1')).getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith('/api/v1/vdi/pools/p1/desktops', expect.objectContaining({ body: JSON.stringify({ action: 'delete', desktopId: 'd1' }) })))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(screen.getByRole('tab', { name: 'Entitlements' }))
    expect(await screen.findByText('Nobody may use this pool yet')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Sessions' }))
    expect(await screen.findByText('No session yet')).toBeTruthy()
  })

  it('has a Portals tab for the provider that lists the broker and the portals, and disables one', async () => {
    answers['/api/v1/vdi/portals'] = { data: [{ id: 'pa', name: 'hq', publicKey: 'k', allowedCidrs: [], enabled: true, lastSeenAt: null, lastVersion: null, createdAt: '', realms: [] }] }
    answers['/api/v1/vdi/broker'] = { data: { fingerprint: 'ff'.repeat(32), port: 11443, listener: 'inactive', lastConfigAt: null } }
    renderWithProviders(<VdiAdmin />)
    fireEvent.click(screen.getByRole('tab', { name: 'Portals' }))
    expect(await screen.findByTestId('vdi-broker-card')).toBeTruthy()
    expect(screen.getByTestId('vdi-broker-fingerprint').textContent).toBe('ff'.repeat(32))
    expect(screen.getByTestId('vdi-portal-pa')).toBeTruthy()
    fireEvent.click(within(screen.getByTestId('vdi-portal-pa')).getByRole('button', { name: 'Disable' }))
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith('/api/v1/vdi/portals/pa', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ enabled: false }) })))
  })

  it('pairs a portal with a realm of any tenant and keeps the dialog open on the configuration block', async () => {
    answers['/api/v1/vdi/realms'] = { data: [{ id: 'r9', tenantId: 'msp', tenantName: 'MSP', kind: 'ldap', name: 'msp-ad', enabled: true, userCount: 0, portalCount: 0, portals: [], createdAt: '' }] }
    answers['/api/v1/vdi/portals'] = { data: [] }
    answers['/api/v1/vdi/broker'] = { data: { fingerprint: 'ee'.repeat(32), port: 8643, listener: 'active', lastConfigAt: null } }
    fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ data: { id: 'p-9', name: 'hq', publicKey: 'k', allowedCidrs: [], enabled: true, lastSeenAt: null, lastVersion: null, createdAt: '', realms: [] } }), { status: 201 }))
    renderWithProviders(<VdiAdmin />)
    fireEvent.click(screen.getByRole('tab', { name: 'Portals' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Pair' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'hq' } })
    fireEvent.change(within(dialog).getByLabelText('Ed25519 public key'), { target: { value: 'KEY' } })
    fireEvent.change(within(dialog).getByLabelText('Allowed sources'), { target: { value: '10.0.0.0/24' } })
    expect([...urls].filter(u => u.startsWith('/api/v1/vdi/realms'))).toEqual(['/api/v1/vdi/realms?allTenants=1'])
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'msp-ad' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Pair' }))
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith('/api/v1/vdi/portals', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ name: 'hq', publicKey: 'KEY', allowedCidrs: ['10.0.0.0/24'], realmIds: ['r9'] }),
    })))
    expect(await within(dialog).findByText('Portal paired')).toBeTruthy()
    expect(within(dialog).getByTestId('vdi-paired-yaml').textContent).toContain('portal_id: "p-9"')
    expect(within(dialog).getByTestId('vdi-paired-yaml').textContent).toContain(`fingerprint: "${'ee'.repeat(32)}"`)
  })

  it('says that the realms are being read, then that they could not be, instead of showing none', async () => {
    answers['/api/v1/vdi/portals'] = { data: [] }
    const group = async () => {
      fireEvent.click(screen.getByRole('tab', { name: 'Portals' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Pair' }))
      return within(await screen.findByRole('group', { name: 'Realms served' }))
    }
    const { unmount } = renderWithProviders(<VdiAdmin />)
    const loading = await group()
    expect(loading.getByText('Reading the realms...')).toBeTruthy()
    expect(loading.queryByText(/nobody can sign in/)).toBeNull()
    unmount()
    failing.add('/api/v1/vdi/realms')
    renderWithProviders(<VdiAdmin />)
    const failed = await group()
    expect(failed.getByText('The list of realms could not be read.')).toBeTruthy()
    expect(failed.getByText(/nobody can sign in/)).toBeTruthy()
  })

  it('sends the realms changed in the settings of a portal once the detach is confirmed', async () => {
    answers['/api/v1/vdi/realms'] = { data: [] }
    answers['/api/v1/vdi/portals'] = { data: [{ id: 'pa', name: 'hq', publicKey: 'k', allowedCidrs: ['10.0.0.0/24'], enabled: true, lastSeenAt: null, lastVersion: null, createdAt: '', realms: [{ id: 'r9', name: 'msp-ad' }] }] }
    renderWithProviders(<VdiAdmin />)
    fireEvent.click(screen.getByRole('tab', { name: 'Portals' }))
    fireEvent.click(within(await screen.findByTestId('vdi-portal-pa')).getByRole('button', { name: 'Settings' }))
    const dialog = within(await screen.findByRole('dialog'))
    fireEvent.click(dialog.getByRole('checkbox', { name: 'msp-ad' }))
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Detach msp-ad' })).getByRole('button', { name: 'Detach' }))
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith('/api/v1/vdi/portals/pa', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ realmIds: [] }) })))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('has a Realms tab for the provider that creates a realm in the chosen tenant', async () => {
    answers['/api/v1/vdi/realms'] = { data: [{ id: 'r1', tenantId: 'default', kind: 'oidc', name: 'sso', enabled: true, userCount: 3, portalCount: 0, portals: [], createdAt: '' }] }
    renderWithProviders(<VdiAdmin />)
    fireEvent.click(screen.getByRole('tab', { name: 'Realms' }))
    expect(await screen.findByTestId('vdi-realm-r1')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'New realm' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'corp' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith('/api/v1/vdi/realms', expect.objectContaining({ method: 'POST' })))
    expect(JSON.parse((fetchSpy.mock.calls[0][1] as any).body)).toEqual({ name: 'corp', kind: 'ldap', enabled: true, tenantId: 'default' })
  })

  it('has a Realms tab for a tenant admin (MSP) that manages its own realms, and says when a realm is in use', async () => {
    tenant.isProvider = false
    answers['/api/v1/vdi/realms'] = { data: [{ id: 'r7', tenantId: 'msp', kind: 'ldap', name: 'msp-ad', enabled: true, userCount: 2, portalCount: 1, createdAt: '' }] }
    renderWithProviders(<VdiAdmin />)
    expect(screen.queryByRole('tab', { name: 'Portals' })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Realms' }))
    const row = await screen.findByTestId('vdi-realm-r7')
    fireEvent.click(within(row).getByRole('button', { name: 'Edit' }))
    let dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('switch', { name: 'Enabled' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith('/api/v1/vdi/realms/r7', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ name: 'msp-ad', enabled: false }) })))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ error: 'realm_in_use' }), { status: 409 }))
    fireEvent.click(within(row).getByRole('button', { name: 'Delete' }))
    dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(await within(dialog).findByText('A user of this realm still has a desktop')).toBeTruthy()
    expect(fetchSpy).toHaveBeenCalledWith('/api/v1/vdi/realms/r7', expect.objectContaining({ method: 'DELETE' }))
  })

  it('has no Portals tab for a tenant that is not the provider (MSP)', () => {
    tenant.isProvider = false
    renderWithProviders(<VdiAdmin />)
    expect(screen.getByRole('tab', { name: 'Pools' })).toBeTruthy()
    expect(screen.queryByRole('tab', { name: 'Portals' })).toBeNull()
  })

  it('deletes a pool after the confirmation', async () => {
    renderWithProviders(<VdiAdmin />)
    fireEvent.click(screen.getByRole('tab', { name: 'Pools' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith('/api/v1/vdi/pools/p1', expect.objectContaining({ method: 'DELETE' })))
  })

  describe('Windows templates and tenant networks', () => {
    const BUILD = { id: 'b1', connectionId: 'c1', vdcId: null, sourceVmid: 125, sourceNode: 'pve1', vmid: 900, node: 'pve1', name: 'win11-rdp', step: 'sysprep', stepAt: '', error: null, errorDetail: null, createdAt: '' }

    it('lists the builds on the pools tab and deletes one', async () => {
      answers['/api/v1/vdi/template-builds'] = { data: [BUILD] }
      renderWithProviders(<VdiAdmin />)
      expect(urls.has('/api/v1/vdi/template-builds')).toBe(false)
      fireEvent.click(screen.getByRole('tab', { name: 'Pools' }))
      fireEvent.click(within(screen.getByTestId('vdi-build-b1')).getByRole('button', { name: 'Delete' }))
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith('/api/v1/vdi/template-builds/b1', expect.objectContaining({ method: 'DELETE' })))
    })

    it('says why a template cannot be forgotten while a pool uses it', async () => {
      answers['/api/v1/vdi/template-builds'] = { data: [{ ...BUILD, step: 'done' }] }
      renderWithProviders(<VdiAdmin />)
      fireEvent.click(screen.getByRole('tab', { name: 'Pools' }))
      fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ error: 'template_in_use' }), { status: 409 }))
      fireEvent.click(within(screen.getByTestId('vdi-build-b1')).getByRole('button', { name: 'Delete' }))
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove from the list' }))
      expect(await screen.findByText(/A pool uses this template/)).toBeTruthy()
    })

    it('opens the form that prepares a Windows template', async () => {
      renderWithProviders(<VdiAdmin />)
      fireEvent.click(screen.getByRole('tab', { name: 'Pools' }))
      fireEvent.click(screen.getByRole('button', { name: 'Prepare a Windows template' }))
      expect(within(await screen.findByRole('dialog')).getByRole('combobox', { name: 'Windows VM' })).toBeTruthy()
    })

    it('shows the allowed networks of the tenants to the provider', () => {
      answers['/api/v1/vdi/tenant-networks'] = { data: [{ tenantId: 't1', name: 'Acme', networks: [], updatedAt: null }] }
      renderWithProviders(<VdiAdmin />)
      fireEvent.click(screen.getByRole('tab', { name: 'Portals' }))
      expect(screen.getByText('Allowed networks per tenant')).toBeTruthy()
    })

    it('never asks for them for a tenant', () => {
      tenant.isProvider = false
      renderWithProviders(<VdiAdmin />)
      for (const tab of screen.getAllByRole('tab')) fireEvent.click(tab)
      expect(urls.has('/api/v1/vdi/tenant-networks')).toBe(false)
    })

    it('reads the pools again when someone else changed one meanwhile', async () => {
      renderWithProviders(<VdiAdmin />)
      fireEvent.click(screen.getByRole('tab', { name: 'Pools' }))
      fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ error: 'pool_changed' }), { status: 409 }))
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
      const dialog = within(await screen.findByRole('dialog'))
      fireEvent.change(dialog.getByLabelText('Name'), { target: { value: 'renamed' } })
      fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(mutate).toHaveBeenCalled())
      expect((dialog.getByLabelText('Name') as HTMLInputElement).value).toBe('renamed')
    })
  })
})

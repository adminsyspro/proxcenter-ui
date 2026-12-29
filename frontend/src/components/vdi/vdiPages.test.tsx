/**
 * roadmap#285: the VDI admin page wires the presentational components to the
 * API. The SWR hook is replaced by fixed answers; fetch is spied.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'

const answers: Record<string, unknown> = {}
const failing = new Set<string>()
const mutate = vi.fn(async () => undefined)
const urls = new Set<string>()
const refresh: Record<string, number | undefined> = {}
vi.mock('@/hooks/useSWRFetch', () => ({
  useSWRFetch: (url: string | null, options?: { refreshInterval?: number }) => {
    if (url) { urls.add(url); refresh[url] = options?.refreshInterval }
    return { data: url ? answers[url.split('?')[0]] : undefined, error: url && failing.has(url.split('?')[0]) ? new Error('boom') : undefined, mutate }
  },
}))
vi.mock('@/contexts/PageTitleContext', () => ({ usePageTitle: () => ({ setPageInfo: vi.fn() }) }))

const tenant = vi.hoisted(() => ({ isProvider: true }))
vi.mock('@/contexts/TenantContext', () => ({
  useTenant: () => ({ isProvider: tenant.isProvider, currentTenant: { id: tenant.isProvider ? 'default' : 'msp', name: 'T' }, availableTenants: [] }),
}))

const rbac = vi.hoisted(() => ({ global: true }))
vi.mock('@/contexts/RBACContext', () => ({
  useRBAC: () => ({ loading: false, hasPermission: () => true, hasGlobalPermission: () => rbac.global }),
}))
vi.mock('@/contexts/LicenseContext', () => ({ Features: { VDI: 'vdi' }, useLicense: () => ({ loading: false, hasFeature: () => true }) }))

import VdiPage from '@/app/(dashboard)/infrastructure/vdi/page'

import VdiAdmin from './VdiAdmin'

const POOL = {
  id: 'p1', name: 'sales', connectionId: 'c1', vdcId: null, templateVmid: 28600, templateNode: 'pve1', namePattern: 'vdi-sales-{n}',
  minSize: 1, maxSize: 3, spareCount: 1, maxConcurrentPerNode: 2, targetNode: null, protocols: ['rdp'], desktopNetworks: ['10.1.0.0/24'], enabled: true, lastError: null, deletingAt: null,
  counts: { total: 1, ready: 1, assigned: 0, inUse: 0, provisioning: 0, prepared: 0, error: 0, deleting: 0 },
}

let fetchSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  for (const k of Object.keys(answers)) delete answers[k]
  failing.clear()
  urls.clear()
  mutate.mockReset().mockResolvedValue(undefined)
  tenant.isProvider = true
  fetchSpy = vi.fn(async () => new Response(JSON.stringify({ data: {} }), { status: 200 }))
  vi.stubGlobal('fetch', fetchSpy)
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('the VDI page', () => {
  afterEach(() => { rbac.global = true })

  it('tells an admin of a part of the tenant what it takes, and asks nothing of the routes', () => {
    rbac.global = false
    renderWithProviders(<VdiPage />)
    expect(screen.getByText('Managing the VDI requires the VDI right on the whole tenant. Ask an administrator for it.')).toBeInTheDocument()
    expect(screen.queryByTestId('vdi-admin')).not.toBeInTheDocument()
    expect([...urls]).toEqual([])
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('opens for an admin of the whole tenant', () => {
    renderWithProviders(<VdiPage />)
    expect(screen.getByTestId('vdi-admin')).toBeInTheDocument()
  })
})

describe('VdiAdmin', () => {
  beforeEach(() => {
    answers['/api/v1/vdi/overview'] = { data: { desktops: { provisioning: 0, ready: 1, assigned: 0, in_use: 0, deleting: 0, error: 0 }, sessions24h: [], peakSessions24h: 0, usersByKind: { ldap: 0, oidc: 0 }, nodes: [], openSessions: 0, vdiUsers: 0, portals: null, resources: null, pools: [{ id: 'p1', name: 'sales', templateName: null, connectionName: 'PVE-PROD', byState: { provisioning: 0, ready: 1, assigned: 0, in_use: 0, deleting: 0, error: 0 }, enabled: true, maxSize: 3, ready: 1, held: 0, total: 1, lastError: null }], alerts: [], recentSessions: [] } }
    answers['/api/v1/vdi/pools'] = { data: [POOL] }
    answers['/api/v1/vdi/options'] = { data: { connections: [{ id: 'c1', name: 'PVE-PROD' }], vdcs: [], templates: [{ connectionId: 'c1', vdcId: null, vmid: 28600, node: 'pve1', name: 'tpl', os: { type: 'windows', name: null } }], allowedNetworks: ['10.1.0.0/24'], vdiUsers: [{ id: 'alice', email: 'alice@x.test', displayName: null, realmName: 'corp', realmKind: 'ldap' }], realms: [{ id: 'r1', name: 'corp', kind: 'ldap' }], groupsByRealm: { r1: [] } } }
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
    expect(icons).toEqual(['ri-dashboard-3-line', 'ri-stack-line', 'ri-computer-line', 'ri-apps-2-line', 'ri-shield-user-line', 'ri-history-line', 'ri-team-line', 'ri-door-open-line'])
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

  describe('what a tab shows before the first answer', () => {
    const LOAD_ERROR = 'The list could not be loaded.'
    const PROVISIONED = { id: 'd1', poolId: 'p1', vmid: 121, node: 'pve1', name: 'vdi-sales-1', state: 'ready', power: 'stopped', lastSessionEndAt: null, error: null, createdAt: '' }
    const LISTS = [
      { tab: 'Pools', url: '/api/v1/vdi/pools', empty: 'No pool yet' },
      { tab: 'Desktops', url: '/api/v1/vdi/pools/p1/desktops', empty: 'No desktop in this pool yet' },
      { tab: 'Entitlements', url: '/api/v1/vdi/pools/p1/entitlements', empty: 'Nobody may use this pool yet' },
      { tab: 'Sessions', url: '/api/v1/vdi/sessions', empty: 'No session yet' },
      { tab: 'Realms', url: '/api/v1/vdi/realms', empty: 'No realm in this tenant' },
      { tab: 'Portals', url: '/api/v1/vdi/portals', empty: 'No portal paired yet' },
      { tab: 'Portals', url: '/api/v1/vdi/tenant-networks', empty: 'No tenant yet' },
      { tab: 'Portals', url: '/api/v1/vdi/domains', empty: 'No domain yet' },
    ]

    const openTab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }))

    beforeEach(() => {
      for (const l of LISTS) answers[l.url] ??= { data: [], total: 0 }
    })

    it.each(LISTS)('$tab: waits for $url, and only then says it is empty', ({ tab, url, empty }) => {
      const answer = url === '/api/v1/vdi/pools' ? { data: [] } : answers[url]
      delete answers[url]
      const { unmount } = renderWithProviders(<VdiAdmin />)
      openTab(tab)
      expect(screen.getAllByRole('progressbar')).toHaveLength(1)
      expect(screen.queryByText(empty)).toBeNull()
      expect(screen.queryByText(LOAD_ERROR)).toBeNull()
      unmount()
      answers[url] = { total: 0, ...(answer as object), data: [] }
      renderWithProviders(<VdiAdmin />)
      openTab(tab)
      expect(screen.getByText(empty)).toBeTruthy()
      expect(screen.queryByRole('progressbar')).toBeNull()
    })

    it.each(LISTS)('$tab: says that $url could not be loaded, not that it is empty', ({ tab, url, empty }) => {
      delete answers[url]
      failing.add(url)
      renderWithProviders(<VdiAdmin />)
      openTab(tab)
      expect(screen.getAllByText(LOAD_ERROR)).toHaveLength(1)
      expect(screen.queryByText(empty)).toBeNull()
      expect(screen.queryByRole('progressbar')).toBeNull()
    })

    it.each(['Desktops', 'Applications', 'Entitlements'])('%s: says that the pools could not be loaded instead of spinning for ever or asking for one', name => {
      delete answers['/api/v1/vdi/pools']
      failing.add('/api/v1/vdi/pools')
      renderWithProviders(<VdiAdmin />)
      openTab(name)
      expect(screen.getByText(LOAD_ERROR)).toBeTruthy()
      expect(screen.queryByText('Create a pool first')).toBeNull()
      expect(screen.queryByRole('progressbar')).toBeNull()
    })

    it('shows the sessions without waiting for the pools', () => {
      delete answers['/api/v1/vdi/pools']
      renderWithProviders(<VdiAdmin />)
      openTab('Sessions')
      expect(screen.getByText('No session yet')).toBeTruthy()
      expect(screen.queryByRole('progressbar')).toBeNull()
    })

    it('keeps the rows it has when a later refresh fails', () => {
      answers['/api/v1/vdi/pools/p1/desktops'] = { data: [PROVISIONED] }
      failing.add('/api/v1/vdi/pools/p1/desktops')
      renderWithProviders(<VdiAdmin />)
      openTab('Desktops')
      expect(screen.getByText('vdi-sales-1')).toBeTruthy()
      expect(screen.queryByText(LOAD_ERROR)).toBeNull()
    })

    it('says that the Windows templates could not be loaded, under the pools', () => {
      failing.add('/api/v1/vdi/template-builds')
      renderWithProviders(<VdiAdmin />)
      openTab('Pools')
      expect(screen.getByText('sales')).toBeTruthy()
      expect(screen.getByText('Windows template preparations')).toBeTruthy()
      expect(screen.getByText(LOAD_ERROR)).toBeTruthy()
    })

    it('leaves the tenant choice within reach while the realms load', () => {
      delete answers['/api/v1/vdi/realms']
      renderWithProviders(<VdiAdmin />)
      openTab('Realms')
      expect(screen.getByRole('button', { name: 'New realm' })).toBeTruthy()
    })

    it('stays on the pool shown when a new one comes before it', () => {
      const { rerender } = renderWithProviders(<VdiAdmin />)
      openTab('Desktops')
      answers['/api/v1/vdi/pools'] = { data: [{ ...POOL, id: 'p0', name: 'atelier' }, POOL] }
      rerender(<VdiAdmin />)
      expect(screen.getByRole('combobox', { name: 'Pool' }).textContent).toBe('sales')
    })

    it.each([
      { tab: 'Desktops', path: 'desktops', former: 'vdi-sales-1', empty: 'No desktop in this pool yet', row: PROVISIONED },
      { tab: 'Entitlements', path: 'entitlements', former: 'sales-team', empty: 'Nobody may use this pool yet', row: { id: 'e1', vdiUserId: null, vdiUserEmail: null, vdiUserName: null, groupRef: 'sales-team', realmId: 'r1', realmName: 'corp', realmKind: 'ldap' } },
    ])('$tab: shows no row of the former pool, nor its page, when another pool is chosen', async ({ tab, path, former, empty, row }) => {
      const many = (prefix: string) => Array.from({ length: 60 }, (_, i) => ({ ...row, id: `${prefix}${i}`, ...(path === 'desktops' ? { name: `${prefix}-${i}` } : { groupRef: `${prefix}-${i}` }) }))
      answers['/api/v1/vdi/pools'] = { data: [POOL, { ...POOL, id: 'p2', name: 'dev' }] }
      answers[`/api/v1/vdi/pools/p1/${path}`] = { data: [row, ...many('old')] }
      renderWithProviders(<VdiAdmin />)
      openTab(tab)
      expect(screen.getByText(former)).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: /next page/i }))
      expect(screen.queryByText(former)).toBeNull()
      const choose = async (name: string) => {
        fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Pool' }))
        fireEvent.click(within(await screen.findByRole('listbox')).getByRole('option', { name }))
      }
      await choose('dev')
      expect(screen.queryByText(/^old-/)).toBeNull()
      expect(screen.queryByText(empty)).toBeNull()
      expect(screen.getByRole('progressbar')).toBeTruthy()
      // An answer already in the cache: straight from one pool to the other, on its first page.
      answers[`/api/v1/vdi/pools/p2/${path}`] = { data: many('new') }
      await choose('sales')
      fireEvent.click(screen.getByRole('button', { name: /next page/i }))
      await choose('dev')
      expect(screen.getByText('new-0')).toBeTruthy()
      expect(screen.queryByText(/^old-/)).toBeNull()
    })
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

  it('asks the server to forget the computers it showed, from the pools and from the desktops', async () => {
    answers['/api/v1/vdi/pools'] = { data: [{ ...POOL, deletingAt: '2026-12-26T10:00:00Z', stuckComputers: [{ id: 'd1', name: 'vdi-1' }, { id: 'd2', name: 'vdi-2' }] }] }
    answers['/api/v1/vdi/pools/p1/desktops'] = { data: [{ id: 'd1', poolId: 'p1', vmid: 121, node: 'pve1', name: 'vdi-1', state: 'deleting', power: 'unknown', assignedVdiUserId: null, assignedVdiUser: null, lastSessionEndAt: null, error: 'ad_unreachable', createdAt: '' }] }
    renderWithProviders(<VdiAdmin />)
    const sent = (desktopIds: string[]) => waitFor(() => expect(fetchSpy).toHaveBeenLastCalledWith('/api/v1/vdi/pools/p1/desktops', expect.objectContaining({ method: 'POST', body: JSON.stringify({ action: 'forget', desktopIds }) })))
    const confirm = async (name: string) => {
      fireEvent.click(await screen.findByRole('button', { name }))
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name }))
    }
    fireEvent.click(screen.getByRole('tab', { name: 'Pools' }))
    await confirm('Forget these 2 computers')
    await sent(['d1', 'd2'])
    fireEvent.click(screen.getByRole('tab', { name: 'Desktops', hidden: true }))
    await confirm('Forget this computer')
    await sent(['d1'])
  })

  describe('with a pool of applications', () => {
    const ALICE = { id: 2, sid: 'S-1-5-21-1-2-3-1104', account: 'VDILAB\\alice', connected: true }
    const APPS = { ...POOL, id: 'pa', name: 'office', type: 'apps', sessionsPerServer: 10, licenseServer: null, domainId: 'dom1', servers: { extra: 0, maintenance: 0 } }
    const SERVER = {
      id: 's1', poolId: 'pa', vmid: 131, node: 'pve1', name: 'srv-1', state: 'ready', power: 'running', assignedVdiUserId: null, assignedVdiUser: null, lastSessionEndAt: null, error: null, createdAt: '',
      server: { maintenance: true, seenAt: null, changedAt: new Date().toISOString(), info: { sessions: [ALICE], trialDays: null, roleInService: true, overridden: [], welcomeMessage: false } },
    }
    const refuse = (status: number, error: string) => fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ error }), { status }))
    const requests = () => fetchSpy.mock.calls.map(([url, init]: any) => [init.method, url, init.body === undefined ? undefined : JSON.parse(init.body)])
    const openTab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }))
    const dialog = async (name?: string | RegExp) => within(await screen.findByRole('dialog', { name }))

    beforeEach(() => {
      answers['/api/v1/vdi/pools'] = { data: [APPS] }
      answers['/api/v1/vdi/pools/pa/desktops'] = { data: [SERVER] }
    })

    it('shows its servers in the tab of the desktops, and ends the maintenance of one', async () => {
      renderWithProviders(<VdiAdmin />)
      openTab('Desktops')
      expect(screen.getByText('1 of 10')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'End maintenance of srv-1' }))
      await waitFor(() => expect(requests()).toEqual([['POST', '/api/v1/vdi/pools/pa/desktops', { action: 'maintenance', desktopId: 's1', on: false }]]))
      await waitFor(() => expect(mutate).toHaveBeenCalled())
    })

    it.each([['Delete', 'delete'], ['Recreate', 'retry']])('sends force only once the server is said to be silent: %s', async (verb, action) => {
      renderWithProviders(<VdiAdmin />)
      openTab('Desktops')
      fireEvent.click(screen.getByRole('button', { name: `${verb} srv-1` }))
      const asked = await dialog()
      refuse(409, 'server_silent')
      fireEvent.click(asked.getByRole('button', { name: verb }))
      fireEvent.click(await asked.findByRole('button', { name: `${verb} anyway` }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(requests()).toEqual([
        ['POST', '/api/v1/vdi/pools/pa/desktops', { action, desktopId: 's1' }],
        ['POST', '/api/v1/vdi/pools/pa/desktops', { action, desktopId: 's1', force: true }],
      ])
    })

    it('gives the server the time to answer before it gives up', async () => {
      const limit = vi.spyOn(AbortSignal, 'timeout')
      renderWithProviders(<VdiAdmin />)
      openTab('Desktops')
      fireEvent.click(screen.getByRole('button', { name: 'Delete srv-1' }))
      fireEvent.click((await dialog()).getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      fireEvent.click(screen.getByRole('button', { name: 'People on srv-1' }))
      fireEvent.click((await dialog('srv-1')).getByRole('button', { name: /^Close the session of/ }))
      fireEvent.click((await dialog(/^Close the session/)).getByRole('button', { name: 'Close the session' }))
      await waitFor(() => expect(limit).toHaveBeenCalledTimes(2))
      for (const [ms] of limit.mock.calls) expect(ms).toBeGreaterThanOrEqual(45_000)
      limit.mockRestore()
    })

    it.each([[200, null], [409, 'session_gone'], [503, 'server_silent']])('closes the session of one person by its number and its SID, and reads the list again after a %i', async (status, code) => {
      renderWithProviders(<VdiAdmin />)
      openTab('Desktops')
      fireEvent.click(screen.getByRole('button', { name: 'People on srv-1' }))
      fireEvent.click((await dialog('srv-1')).getByRole('button', { name: /^Close the session of/ }))
      const confirm = await dialog(/^Close the session/)
      if (code) refuse(status, code)
      mutate.mockClear()
      fireEvent.click(confirm.getByRole('button', { name: 'Close the session' }))
      await waitFor(() => expect(mutate).toHaveBeenCalled())
      expect(requests()).toEqual([['DELETE', '/api/v1/vdi/pools/pa/desktops/s1/sessions', { id: 2, sid: ALICE.sid }]])
    })

    it('keeps the maintenance button busy until the list is read again', async () => {
      let read = () => {}
      renderWithProviders(<VdiAdmin />)
      openTab('Desktops')
      const b = screen.getByRole('button', { name: 'End maintenance of srv-1' })
      mutate.mockImplementationOnce(() => new Promise<undefined>(resolve => { read = () => resolve(undefined) }))
      fireEvent.click(b)
      await waitFor(() => expect(mutate).toHaveBeenCalled())
      fireEvent.click(b)
      expect(b.getAttribute('aria-disabled')).toBe('true')
      expect(requests()).toHaveLength(1)
      await act(async () => read())
      await waitFor(() => expect(b.getAttribute('aria-disabled')).toBeNull())
    })

    it('says what the page refuses in the words of servers', async () => {
      renderWithProviders(<VdiAdmin />)
      openTab('Desktops')
      refuse(409, 'provisioning')
      fireEvent.click(screen.getByRole('button', { name: 'End maintenance of srv-1' }))
      expect(await screen.findByText('The server is still being created')).toBeTruthy()
    })

    it('warns of a network shared with a portal in the words of servers', async () => {
      renderWithProviders(<VdiAdmin />)
      openTab('Pools')
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ data: { warnings: ['overlaps_portal_sources'] } })))
      fireEvent.click((await dialog()).getByRole('button', { name: 'Save' }))
      expect(await screen.findByText(/Keep servers and portals in separate networks\./)).toBeTruthy()
    })

    it('gives the deletion of a pool the time of the others, then lets its dialog go', async () => {
      const late = new AbortController()
      const limit = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(late.signal)
      renderWithProviders(<VdiAdmin />)
      openTab('Pools')
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
      const asked = await dialog()
      fetchSpy.mockImplementationOnce(() => new Promise((_resolve, reject) => late.signal.addEventListener('abort', () => reject(new Error('aborted')))))
      fireEvent.click(asked.getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(limit).toHaveBeenCalledExactlyOnceWith(60_000))
      expect((asked.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true)
      late.abort()
      expect(await screen.findByText(/ProxCenter has not answered in time/)).toBeTruthy()
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      limit.mockRestore()
    })

    it('has nothing to give in the entitlements, and asks for none', () => {
      renderWithProviders(<VdiAdmin />)
      openTab('Entitlements')
      expect(screen.getByText('Rights are given application by application.')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Add' })).toBeNull()
      expect([...urls].filter(u => u.includes('entitlements'))).toEqual([])
    })

    describe('and the tab of the applications', () => {
      const DESIGN = { ...APPS, id: 'pb', name: 'design' }
      const APP = { id: 'a1', name: 'Word', path: 'C:\\word.exe', args: null, enabled: true, icon: null, entitlements: 1, servers: { ready: 1, holding: 1, missing: 0 } }
      const shown = () => screen.getByRole('combobox', { name: 'Pool' }).textContent

      beforeEach(() => {
        answers['/api/v1/vdi/pools'] = { data: [POOL, APPS, DESIGN] }
        answers['/api/v1/vdi/pools/pa/apps'] = { data: [APP] }
        answers['/api/v1/vdi/pools/pb/apps'] = { data: [{ ...APP, id: 'a2', name: 'Figma' }] }
        delete answers['/api/v1/vdi/pools/pa/desktops']
      })

      it('offers the pools of applications only, and shows those of the one chosen', async () => {
        renderWithProviders(<VdiAdmin />)
        openTab('Applications')
        expect(shown()).toBe('office')
        expect(screen.getByText('Word')).toBeTruthy()
        expect(refresh['/api/v1/vdi/pools/pa/apps']).toBe(10_000)
        fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Pool' }))
        const list = await screen.findByRole('listbox')
        expect(within(list).getAllByRole('option').map(o => o.textContent)).toEqual(['office', 'design'])
        fireEvent.click(within(list).getByRole('option', { name: 'design' }))
        expect(screen.getByText('Figma')).toBeTruthy()
        expect(screen.queryByText('Word')).toBeNull()
      })

      it('shows nothing of the former pool while the next one loads', async () => {
        delete answers['/api/v1/vdi/pools/pb/apps']
        renderWithProviders(<VdiAdmin />)
        openTab('Applications')
        fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Pool' }))
        fireEvent.click(within(await screen.findByRole('listbox')).getByRole('option', { name: 'design' }))
        expect(screen.getByRole('progressbar')).toBeTruthy()
        expect(screen.queryByText('Word')).toBeNull()
      })

      it('says that there is no pool of applications, and offers none to choose', () => {
        answers['/api/v1/vdi/pools'] = { data: [POOL] }
        renderWithProviders(<VdiAdmin />)
        openTab('Applications')
        expect(screen.getByText('No pool of applications')).toBeTruthy()
        expect(screen.queryByRole('combobox', { name: 'Pool' })).toBeNull()
        // The pool of desktops is still the one of the other tabs.
        openTab('Desktops')
        expect(shown()).toBe('sales')
      })

      it('keeps the pool chosen in it apart from the one of the other tabs', async () => {
        answers['/api/v1/vdi/pools/p1/desktops'] = { data: [] }
        renderWithProviders(<VdiAdmin />)
        const choose = async (name: string) => {
          fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Pool' }))
          fireEvent.click(within(await screen.findByRole('listbox')).getByRole('option', { name }))
          await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
        }
        openTab('Desktops')
        expect(shown()).toBe('sales')
        openTab('Applications')
        await choose('design')
        openTab('Desktops')
        expect(shown()).toBe('sales')
        openTab('Entitlements')
        expect(shown()).toBe('sales')
        openTab('Applications')
        expect(shown()).toBe('design')
      })

      it('opens from the entitlements, on the same pool', async () => {
        renderWithProviders(<VdiAdmin />)
        openTab('Entitlements')
        fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Pool' }))
        fireEvent.click(within(await screen.findByRole('listbox')).getByRole('option', { name: 'design' }))
        fireEvent.click(screen.getByRole('button', { name: 'Applications', hidden: true }))
        expect(screen.getByRole('tab', { name: 'Applications', hidden: true }).getAttribute('aria-selected')).toBe('true')
        expect(screen.getByRole('combobox', { name: 'Pool', hidden: true }).textContent).toBe('design')
        expect(screen.getByText('Figma')).toBeTruthy()
      })
    })

    it.each([
      ['people are said to be signed in', 'server_has_sessions', 'Sessions are still open'],
      ['a server is said to be silent', 'server_silent', /Cannot tell whether people/],
    ])('is deleted with ?force=1 only once %s', async (_what, code, ofPage) => {
      renderWithProviders(<VdiAdmin />)
      openTab('Pools')
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
      const asked = await dialog()
      refuse(409, code)
      fireEvent.click(asked.getByRole('button', { name: 'Delete' }))
      fireEvent.click(await asked.findByRole('button', { name: 'Delete anyway' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(requests()).toEqual([['DELETE', '/api/v1/vdi/pools/pa', undefined], ['DELETE', '/api/v1/vdi/pools/pa?force=1', undefined]])
      // The question was the dialog's: nothing is left to report on the page.
      expect(screen.queryByText(ofPage)).toBeNull()
    })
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

  describe('Active Directory domains', () => {
    const DOMAIN = { id: 'dom1', name: 'Head office', dnsName: 'corp.test', netbiosName: 'CORP', controllers: ['dc1.corp.test'], caPem: null, bindUser: 'svc', hasPassword: true, computersOu: 'OU=VDI,DC=corp,DC=test', tenants: [], state: { status: 'unknown', unusable: [] } }
    const openPortals = () => {
      answers['/api/v1/vdi/domains'] = { data: [DOMAIN] }
      answers['/api/v1/vdi/tenant-networks'] = { data: [{ tenantId: 't1', name: 'Acme', networks: [], updatedAt: null }] }
      renderWithProviders(<VdiAdmin />)
      fireEvent.click(screen.getByRole('tab', { name: 'Portals' }))
      return within(screen.getByTestId('vdi-domain-dom1'))
    }

    it('are managed by the provider, beside the networks of the tenants', async () => {
      const row = openPortals()
      fireEvent.click(row.getByRole('button', { name: 'Edit' }))
      const dialog = within(await screen.findByRole('dialog'))
      fireEvent.click(dialog.getByRole('checkbox', { name: 'Acme' }))
      fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith('/api/v1/vdi/domains/dom1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ lendTo: ['t1'] }) })))
      // The list, and the choice of the pool form.
      await waitFor(() => expect(mutate).toHaveBeenCalledTimes(2))
    })

    it('are read again every 30 s, and close their dialog without waiting for the lists', async () => {
      const row = openPortals()
      expect(refresh['/api/v1/vdi/domains']).toBe(30_000)
      mutate.mockImplementation(() => new Promise(() => {}))
      fireEvent.click(row.getByRole('button', { name: 'Edit' }))
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      fireEvent.click(row.getByRole('button', { name: 'Delete' }))
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it.each(['Save', 'Test'])('are read again after a refusal of %s', async button => {
      const row = openPortals()
      fireEvent.click(row.getByRole('button', { name: 'Edit' }))
      const dialog = within(await screen.findByRole('dialog'))
      fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ error: 'not_found' }), { status: 404 }))
      fireEvent.click(dialog.getByRole('button', { name: button }))
      expect(await dialog.findByText(/deleted meanwhile/)).toBeTruthy()
      expect(mutate).toHaveBeenCalled()
    })

    it('are tested, and refused with the names of the pools', async () => {
      const row = openPortals()
      fireEvent.click(row.getByRole('button', { name: 'Edit' }))
      const dialog = within(await screen.findByRole('dialog'))
      fetchSpy.mockImplementation(async (url: string) => (url.endsWith('/test')
        ? new Response(JSON.stringify({ data: { ok: false, controller: null, steps: [{ step: 'connect', ok: false, code: 'ad_unreachable' }], names: null, leftover: null } }), { status: 200 })
        : new Response(JSON.stringify({ error: 'domain_in_use', pools: ['sales'] }), { status: 409 })))
      fireEvent.click(dialog.getByRole('button', { name: 'Test' }))
      expect(await dialog.findByText(/No controller answers/)).toBeTruthy()
      fireEvent.change(dialog.getByLabelText('DNS name'), { target: { value: 'other.test' } })
      fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
      expect(await dialog.findByText(/sales/)).toBeTruthy()
    })

    it('are deleted', async () => {
      const row = openPortals()
      fireEvent.click(row.getByRole('button', { name: 'Delete' }))
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith('/api/v1/vdi/domains/dom1', expect.objectContaining({ method: 'DELETE' })))
    })

    it.each(['Save', 'Delete'])('say after 30 s without an answer that nobody knows what came of %s, and let go', async action => {
      const limit = new AbortController()
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal)
      const row = openPortals()
      // The headers may come, and nothing after.
      fetchSpy.mockImplementation((_url: string, init: RequestInit) => new Promise((resolve, reject) => {
        if (action === 'Delete') return resolve({ ok: true, json: () => new Promise((_, no) => init.signal!.addEventListener('abort', () => no(init.signal!.reason))) } as any)
        init.signal!.addEventListener('abort', () => reject(init.signal!.reason))
      }))
      fireEvent.click(row.getByRole('button', { name: action === 'Save' ? 'Edit' : 'Delete' }))
      const dialog = within(await screen.findByRole('dialog'))
      fireEvent.click(dialog.getByRole('button', { name: action }))
      await waitFor(() => expect(fetchSpy).toHaveBeenCalled())
      expect(timeout).toHaveBeenCalledExactlyOnceWith(30_000)
      mutate.mockClear()
      await act(async () => limit.abort(new DOMException('too long', 'TimeoutError')))
      expect((await dialog.findByText(/has not answered in time/)).textContent).toMatch(/not known.*look at the list/)
      expect(mutate).toHaveBeenCalled()
      timeout.mockRestore()
      fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('are never asked for nor shown to a tenant', () => {
      tenant.isProvider = false
      renderWithProviders(<VdiAdmin />)
      for (const tab of screen.getAllByRole('tab')) fireEvent.click(tab)
      expect([...urls].filter(u => u.includes('domains'))).toEqual([])
      expect(screen.queryByText('Active Directory domains')).toBeNull()
    })

    it('reads the pools again when a desktop came before the change of domain', async () => {
      renderWithProviders(<VdiAdmin />)
      fireEvent.click(screen.getByRole('tab', { name: 'Pools' }))
      fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ error: 'pool_has_desktops' }), { status: 409 }))
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(mutate).toHaveBeenCalled())
    })
  })
})

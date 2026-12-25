import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

interface Swr { data?: unknown; mutate?: () => Promise<void> }

// Stable values across renders: several of them sit in effect dependencies.
const h = vi.hoisted(() => ({
  t: (key: string) => key,
  push: (() => {}) as (url: string) => void,
  router: { push: (url: string) => h.push(url) },
  updateSettings: (() => {}) as (patch: object) => void,
  changeLocale: (() => {}) as (loc: string) => void,
  openWhatsNew: (() => {}) as () => void,
  signOut: (() => {}) as (to: string) => void,
  download: (() => {}) as (url: string) => void,
  updateTask: (() => {}) as (id: string, patch: object) => void,
  session: { data: { user: { name: 'Jane  Doe ', email: 'jane@example.com' } } },
  license: {} as Record<string, unknown>,
  permissions: null as string[] | null,
  tenant: 'default',
  branding: {} as Record<string, unknown>,
  tasks: [] as unknown[],
  alerts: {} as Swr, summary: {} as Swr, recs: {} as Swr, version: {} as Swr, health: {} as Swr, haConfig: {} as Swr, haCluster: {} as Swr
}))

vi.mock('next-intl', () => ({ useTranslations: () => h.t }))
vi.mock('next/navigation', () => ({ useRouter: () => h.router }))
vi.mock('next-auth/react', () => ({ useSession: () => h.session }))
vi.mock('@/lib/auth/federatedSignOut', () => ({ federatedSignOut: async (to: string) => h.signOut(to) }))
vi.mock('@/contexts/BrandingContext', () => ({ useBranding: () => ({ branding: h.branding }) }))
vi.mock('@/contexts/LocaleContext', () => ({ useLocale: () => ({ locale: 'en', locales: ['en', 'fr'], changeLocale: h.changeLocale, isPending: false }) }))
vi.mock('@core/hooks/useSettings', () => ({ useSettings: () => ({ updateSettings: h.updateSettings }) }))
vi.mock('@/contexts/PageTitleContext', () => ({ usePageTitle: () => ({ title: 'Inventory', subtitle: 'All clusters', icon: 'ri-server-line' }) }))
vi.mock('@/contexts/LicenseContext', async importOriginal => ({ ...(await importOriginal<object>()), useLicense: () => h.license }))
vi.mock('@/contexts/RBACContext', () => ({
  useRBAC: () => ({ roles: [{ name: 'Super Admin', color: '#123456' }], hasPermission: (p: string) => !h.permissions || h.permissions.includes(p) })
}))
vi.mock('@/contexts/TenantContext', () => ({ useTenant: () => ({ currentTenant: { id: h.tenant } }) }))
vi.mock('@/contexts/ProxCenterTasksContext', () => ({ useProxCenterTasks: () => ({ tasks: h.tasks, updateTask: h.updateTask }) }))
vi.mock('@/hooks/useNavbarNotifications', () => ({
  useActiveAlerts: () => h.alerts, useVersionCheck: () => h.version, useOrchestratorHealth: () => h.health, useHaClusterHealth: () => h.haCluster
}))
vi.mock('@/hooks/useDRS', () => ({ useDRSRecommendations: () => h.recs, useDRSSettings: () => ({}) }))
vi.mock('@/hooks/useAlerts', () => ({ useAlertsSummary: () => h.summary }))
vi.mock('@/components/settings/ha/useHaConfig', () => ({ useHaConfig: () => h.haConfig }))
vi.mock('@/components/compliance/frameworksTab.helpers', () => ({ triggerUrlDownload: (url: string) => h.download(url) }))
vi.mock('@components/layout/shared/ThemeDropdown', () => ({ default: () => null }))
vi.mock('@components/layout/shared/TasksDropdown', () => ({ default: () => null }))
vi.mock('@components/layout/shared/TenantSwitcher', () => ({ default: () => null }))
vi.mock('@components/layout/shared/VdcSwitcher', () => ({ default: () => null }))
vi.mock('@components/layout/shared/AIChatWidget', () => ({ default: ({ available }: { available: boolean }) => (available ? <div>assistant</div> : null) }))
vi.mock('@components/layout/shared/CommandPalette', () => ({ default: ({ open }: { open: boolean }) => (open ? <div>palette</div> : null) }))
vi.mock('@components/dialogs/WhatsNewDialog', () => ({
  default: () => null,
  useWhatsNew: () => ({ open: false, hasUnseen: true, handleOpen: h.openWhatsNew, handleClose: () => {} })
}))

import HorizontalNavbarContent from '@components/layout/horizontal/NavbarContent'
import NavbarContent from './NavbarContent'

const alert = (over: object = {}) => ({
  id: 'a1', message: 'CPU high', severity: 'critical', type: 'cpu', resource: 'pve1', connection_id: 'c1', occurrences: 4,
  first_seen_at: new Date().toISOString(), last_seen_at: new Date().toISOString(), ...over
})

let fetchMock: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>>

beforeEach(() => {
  for (const name of ['push', 'updateSettings', 'changeLocale', 'openWhatsNew', 'signOut', 'download', 'updateTask'] as const) h[name] = vi.fn()
  for (const name of ['alerts', 'summary', 'recs', 'version', 'health', 'haConfig', 'haCluster'] as const) h[name] = { mutate: vi.fn(async () => {}) }
  h.license = { hasFeature: () => true, loading: false, offline: false, status: null, isEnterprise: true }
  h.permissions = null
  h.tenant = 'default'
  h.branding = {}
  h.tasks = []
  fetchMock = vi.fn(async (url: string) => ({
    ok: true,
    json: async () => (url.includes('github') ? { stargazers_count: 1234 } : { data: { enabled: true } })
  }))
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('open', vi.fn())
  vi.stubGlobal('confirm', vi.fn(() => true))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const icon = (name: string) => {
  const el = document.querySelector(`.${name}`)
  if (!el) throw new Error(`no ${name}`)

  return el
}
const openBell = () => fireEvent.click(icon('ri-notification-3-line'))
const posted = () => fetchMock.mock.calls.filter(c => c[1]?.method).map(c => `${c[1]?.method} ${c[0]}`)

describe('navbar', () => {
  it('shows the page title, the initials and the stars, and turns the assistant on', async () => {
    render(<NavbarContent />)

    expect(screen.getByText('Inventory')).toBeTruthy()
    expect(screen.getByText('JD')).toBeTruthy()
    expect(await screen.findByText('1.2k')).toBeTruthy()
    expect(await screen.findByText('assistant')).toBeTruthy()
  })

  it('never calls GitHub on an air-gapped instance', () => {
    h.license = { ...h.license, offline: true, hasFeature: () => false }
    render(<NavbarContent />)

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('opens the palette on Ctrl+K and closes it on Escape', () => {
    render(<NavbarContent />)
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    expect(screen.getByText('palette')).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByText('palette')).toBeNull()
  })

  it('switches to the layout the header does not use', () => {
    render(<NavbarContent />)
    fireEvent.click(icon('ri-layout-top-line'))
    expect(h.updateSettings).toHaveBeenCalledWith({ layout: 'horizontal' })
    cleanup()

    render(<HorizontalNavbarContent />)
    fireEvent.click(icon('ri-layout-left-line'))
    expect(h.updateSettings).toHaveBeenLastCalledWith({ layout: 'vertical' })
  })

  it('changes the language', () => {
    render(<NavbarContent />)
    fireEvent.click(icon('ri-translate-2'))
    fireEvent.click(screen.getByText('languages.fr'))

    expect(h.changeLocale).toHaveBeenCalledWith('fr')
  })

  it('shows the HA badge of a deployed cluster', () => {
    h.haConfig = { data: { deploymentState: 'deployed', nodes: [{ name: 'a', maintenance: true }] } }
    h.haCluster = { data: { patroni: { members: ['a', 'b', 'c'].map(name => ({ name, state: 'running' })) } } }
    render(<NavbarContent />)
    expect(screen.getByLabelText('ha.degraded')).toBeTruthy()

    fireEvent.click(screen.getByLabelText('ha.degraded'))
    expect(h.push).toHaveBeenCalledWith('/settings')
  })
})

describe('navbar bell', () => {
  it('says so when nothing is active', () => {
    render(<NavbarContent />)
    openBell()

    expect(screen.getByText('alerts.noActiveAlerts')).toBeTruthy()
  })

  it('counts every active alert, and acknowledges or resolves the listed ones', async () => {
    h.alerts = { data: { data: [alert(), alert({ id: 'a2', message: 'Disk', severity: 'warning', occurrences: 1 })] }, mutate: vi.fn(async () => {}) }
    h.summary = { data: { total_active: 42, critical: 30, warning: 12 }, mutate: vi.fn(async () => {}) }
    render(<NavbarContent />)
    expect(screen.getByText('42')).toBeTruthy()
    openBell()
    expect(screen.getByText('30 alerts.criticals')).toBeTruthy()
    expect(screen.getByText('×4')).toBeTruthy()

    fireEvent.click(screen.getAllByLabelText('alerts.acknowledge')[0])
    fireEvent.click(screen.getAllByLabelText('common.delete')[1])
    fireEvent.click(screen.getByLabelText('alerts.resolveAll'))
    fireEvent.click(screen.getByLabelText('alerts.acknowledgeAll'))

    await waitFor(() => expect(posted()).toHaveLength(5))
    expect(posted()).toEqual(expect.arrayContaining([
      'POST /api/v1/orchestrator/alerts/a1/acknowledge',
      'POST /api/v1/orchestrator/alerts/a2/resolve',
      'DELETE /api/v1/orchestrator/alerts',
      'POST /api/v1/orchestrator/alerts/a2/acknowledge'
    ]))
    // Opening the bell, then each of the four actions, refreshes the rows.
    await waitFor(() => expect(h.alerts.mutate).toHaveBeenCalledTimes(5))

    fireEvent.click(screen.getByText('CPU high'))
    expect(h.push).toHaveBeenCalledWith('/operations/alerts')
  })

  it('tells a provider administrator about the update, the licence and the node limit', () => {
    h.version = { data: { updateAvailable: true, latestVersion: '1.6.1', releaseUrl: 'https://example.com/r' } }
    h.license = {
      ...h.license,
      status: { licensed: true, expiration_warn: true, days_remaining: 5, node_status: { exceeded: true, current_nodes: 4, max_nodes: 3 } }
    }
    render(<NavbarContent />)
    openBell()

    fireEvent.click(screen.getByLabelText('about.viewRelease'))
    expect(window.open).toHaveBeenCalledWith('https://example.com/r', '_blank')
    fireEvent.click(screen.getByLabelText('license.nodeLimitUpgrade'))
    expect(window.open).toHaveBeenLastCalledWith('https://proxcenter.io/account/subscribe', '_blank', 'noopener')
    expect(h.push).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText('license.expirationWarning'))
    expect(h.push).toHaveBeenCalledWith('/settings')
    openBell()
    fireEvent.click(screen.getByText('about.newVersionAvailable'))
    expect(h.openWhatsNew).toHaveBeenCalled()
  })

  it('hides the state of the installation from a tenant administrator', () => {
    h.tenant = 'acme'
    h.version = { data: { updateAvailable: true, latestVersion: '1.6.1', releaseUrl: null } }
    h.license = { ...h.license, status: { binding_error: 'mismatch' } }
    render(<NavbarContent />)
    openBell()

    expect(screen.getByText('alerts.noActiveAlerts')).toBeTruthy()
  })

  it('lists the DRS recommendations and opens their page', () => {
    h.recs = { data: [{ id: 'r1', connection_id: 'c1', vm_name: 'web-01', source_node: 'pve1', target_node: 'pve2', priority: 'high', status: 'pending', score: 1 }] }
    render(<NavbarContent />)
    openBell()

    expect(screen.getByText('1 DRS')).toBeTruthy()
    fireEvent.click(screen.getByText('web-01'))
    expect(h.push).toHaveBeenCalledWith('/automation/drs')
  })

  it('downloads a finished report and drops its row', () => {
    h.tasks = [{ id: 't1', type: 'report', status: 'done', label: 'ISO 27001', downloadUrl: '/r.pdf', createdAt: Date.now() }]
    render(<NavbarContent />)
    openBell()
    fireEvent.click(screen.getByTestId('report-bell-row'))

    expect(h.download).toHaveBeenCalledWith('/r.pdf')
    expect(h.updateTask).toHaveBeenCalledWith('t1', { dismissed: true })
  })
})

describe('navbar user menu', () => {
  const openMenu = () => fireEvent.click(screen.getByText('JD'))

  it('names the user and the role, and shows the backend health', () => {
    h.health = { data: { status: 'healthy', components: { database: { status: 'ok' }, drs: { enabled: true, active_migrations: 2 } } } }
    render(<NavbarContent />)
    openMenu()

    expect(screen.getByText('jane@example.com')).toBeTruthy()
    expect(screen.getByText('Super Admin')).toBeTruthy()
    expect(screen.getByText('pxcore.operational')).toBeTruthy()
  })

  it('reports a database the backend lost', () => {
    h.health = { data: { status: 'healthy', components: { database: { status: 'down' } } } }
    render(<NavbarContent />)
    openMenu()

    expect(screen.getByText('pxcore.error')).toBeTruthy()
  })

  it('opens the pages of the menu, the news, and logs out', async () => {
    render(<NavbarContent />)
    openMenu()
    fireEvent.click(screen.getByText('navbar.profile'))
    fireEvent.click(screen.getByText('navigation.settings'))
    fireEvent.click(screen.getByText('navigation.users'))
    fireEvent.click(screen.getByText('whatsNew.title'))
    fireEvent.click(screen.getByText('auth.logout'))

    expect(vi.mocked(h.push).mock.calls.map(c => c[0])).toEqual(['/profile', '/settings', '/security/users'])
    expect(h.openWhatsNew).toHaveBeenCalled()
    await waitFor(() => expect(h.signOut).toHaveBeenCalledWith('/login'))
  })
})

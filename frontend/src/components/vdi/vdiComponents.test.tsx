/**
 * roadmap#285: the VDI screens. Presentational components take their rows and
 * callbacks as props; the pages fetch. Confirmations are MUI dialogs, never
 * window.confirm.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTheme, rgbToHex } from '@mui/material/styles'
import { act, cleanup } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import { menuData } from '@/@menu/menuData'
import de from '@/messages/de.json'
import en from '@/messages/en.json'
import es from '@/messages/es.json'
import fr from '@/messages/fr.json'
import ko from '@/messages/ko.json'
import zhCN from '@/messages/zh-CN.json'

import PoolDialog from './PoolDialog'
import PoolsTable from './PoolsTable'
import DesktopsTable from './DesktopsTable'
import EntitlementsList from './EntitlementsList'
import SessionsTable from './SessionsTable'
import SessionDialog from './SessionDialog'
import PortalsTab from './PortalsTab'
import PortalDialog from './PortalDialog'
import RealmsList from './RealmsList'
import VdiOverview from './VdiOverview'
import BuildFailure from './BuildFailure'
import TemplateBuildDialog from './TemplateBuildDialog'
import TenantNetworksCard from './TenantNetworksCard'
import DomainDialog from './DomainDialog'
import DomainsCard from './DomainsCard'
import type { VdiDomainReport, VdiDomainRow, VdiOverviewData, VdiPortalRow, VdiRealmRow } from './types'

const swr = vi.hoisted(() => ({ urls: [] as (string | null)[], answer: undefined as unknown, mutate: vi.fn() }))
vi.mock('@/hooks/useSWRFetch', () => ({
  useSWRFetch: (url: string | null) => { swr.urls.push(url); return { data: url ? swr.answer : undefined, error: undefined, mutate: swr.mutate } },
}))

afterEach(() => { cleanup(); vi.restoreAllMocks(); swr.urls.length = 0; swr.answer = undefined; swr.mutate.mockClear() })

const OPTIONS = {
  connections: [{ id: 'c1', name: 'PVE-PROD' }],
  vdcs: [],
  templates: [{ connectionId: 'c1', vdcId: null, vmid: 28600, node: 'pve1', name: 'win11-tpl', os: { type: 'windows' as const, name: 'Windows 11' } }],
  vdiUsers: [{ id: 'alice', email: 'alice@x.test', displayName: 'Alice', realmName: 'corp', realmKind: 'ldap' as const }],
  realms: [{ id: 'r1', name: 'corp', kind: 'ldap' as const }, { id: 'r2', name: 'sso', kind: 'oidc' as const }],
  groupsByRealm: { r1: ['CN=VDI-Sales,OU=Groups'], r2: ['admins'] } as Record<string, string[]>,
}

/** Realms of two tenants, two of them with the same name. */
const REALMS: VdiRealmRow[] = [
  { id: 'r1', tenantId: 'default', tenantName: 'Provider', kind: 'ldap', name: 'corp', enabled: true, emailsVerified: false, userCount: 42, portalCount: 1, createdAt: '' },
  { id: 'r2', tenantId: 'default', tenantName: 'Provider', kind: 'oidc', name: 'sso', enabled: true, emailsVerified: false, userCount: 0, portalCount: 0, createdAt: '' },
  { id: 'r3', tenantId: 'msp', tenantName: 'MSP', kind: 'ldap', name: 'corp', enabled: true, emailsVerified: false, userCount: 1, portalCount: 0, createdAt: '' },
]

const CHOICES = [{ id: 'r1', label: 'corp' }, { id: 'r2', label: 'sso' }]

const POOL = {
  id: 'p1', name: 'sales', connectionId: 'c1', vdcId: null, templateVmid: 28600, templateNode: 'pve1', namePattern: 'vdi-sales-{n}',
  minSize: 2, maxSize: 5, spareCount: 1, maxConcurrentPerNode: 2, targetNode: null, protocols: ['rdp'], desktopNetworks: ['10.1.0.0/24'], enabled: true,
  lastError: null, deletingAt: null, counts: { total: 3, ready: 1, assigned: 2, inUse: 1, provisioning: 0, prepared: 0, error: 0, deleting: 0 },
}
/** A pool made before RDP: stored with no protocol, and so for good. */
const OLD_POOL = { ...POOL, protocols: [] as string[], desktopNetworks: [] as string[] }
/** A tenant whose new pool already has its desktop networks. */
const READY = { ...OPTIONS, allowedNetworks: ['10.1.0.0/24'] }
const TO_PREPARE_HELP = 'Users see this pool but cannot open it. Create a new pool to replace it.'
const NEEDS_SYSTEM = 'The template must be Windows or Linux.'
const NETWORKS_HELP = 'A DHCP must give the desktops an address on these networks. CIDR, one per line, such as 10.0.0.0/24.'

describe('menu', () => {
  it('puts VDI administration in the menu behind its right and its licence feature, and no desktop page', () => {
    const flat = (items: any[]): any[] => items.flatMap(i => [i, ...flat(i.children ?? [])])
    const all = flat(menuData())
    expect(all.find(i => i.href === '/infrastructure/vdi')).toMatchObject({ permissions: ['vdi.manage'], requiredFeature: 'vdi' })
    expect(all.find(i => i.href === '/my-desktops')).toBeUndefined()
  })
})

describe('PoolsTable', () => {
  it('tells how many desktops of an RDP pool are prepared, only while some are not', () => {
    const line = (over: Partial<typeof POOL>, counts: Partial<typeof POOL.counts>) => {
      const { unmount } = renderWithProviders(<PoolsTable pools={[{ ...POOL, ...over, counts: { ...POOL.counts, ...counts } }]} options={OPTIONS} onEdit={vi.fn()} onDelete={vi.fn()} onForget={vi.fn()} />)
      const said = screen.queryByText(/prepared/)?.textContent ?? null
      unmount()
      return said
    }
    expect(line({ protocols: ['rdp'] }, { prepared: 1, provisioning: 2 })).toBe('1 prepared out of 3')
    expect(line({ protocols: ['rdp'] }, { prepared: 0, provisioning: 3 })).toBe('0 prepared out of 3')
    expect(line({ protocols: ['rdp'] }, { prepared: 3, provisioning: 0 })).toBeNull()
    expect(line({ protocols: [] }, { prepared: 0, provisioning: 2 })).toBeNull()
  })

  it('says of a pool that it is active or not, whatever its desktops open over', () => {
    renderWithProviders(<PoolsTable pools={[{ ...OLD_POOL, id: 'old' }, { ...POOL, enabled: false }]} options={OPTIONS} onEdit={vi.fn()} onDelete={vi.fn()} onForget={vi.fn()} />)
    const state = (id: string) => within(screen.getByTestId(`vdi-pool-${id}`)).getAllByRole('cell')[6].textContent
    expect(state('old')).toBe('Active')
    expect(state('p1')).toBe('Disabled')
  })

  it('shows the counts, the location, the template and why a pool is stuck', () => {
    renderWithProviders(<PoolsTable pools={[{ ...POOL, lastError: 'template_missing' }]} options={OPTIONS} onEdit={vi.fn()} onDelete={vi.fn()} onForget={vi.fn()} />)
    expect(screen.getByText('1 free · 2 assigned · 3/5')).toBeTruthy()
    expect(screen.getByText('PVE-PROD')).toBeTruthy()
    expect(screen.getByText('win11-tpl')).toBeTruthy()
    expect(screen.getByText('The template is gone or is no longer a template')).toBeTruthy()
  })

  it('confirms a deletion in a dialog that says how many desktops go', async () => {
    const onDelete = vi.fn()
    renderWithProviders(<PoolsTable pools={[POOL]} options={OPTIONS} onEdit={vi.fn()} onDelete={onDelete} onForget={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/Its 3 desktops will be destroyed/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(onDelete).toHaveBeenCalledWith(POOL)
  })

  it.each([
    [0, null, 'This pool has no desktop. This cannot be undone.'],
    [1, null, 'Its desktop will be destroyed in Proxmox, even if it is assigned. This cannot be undone.'],
    [1, 'dom1', 'Its desktop will be destroyed in Proxmox, even if it is assigned. Its computer will be deleted from the domain. This cannot be undone.'],
    [4, 'dom1', 'Its 4 desktops will be destroyed in Proxmox, assigned ones included. Their computers will be deleted from the domain. This cannot be undone.'],
    [0, 'dom1', 'This pool has no desktop. This cannot be undone.'],
  ])('says what goes with %i desktops, domain %s', async (total, domainId, text) => {
    renderWithProviders(<PoolsTable pools={[{ ...POOL, domainId, counts: { ...POOL.counts, total } }]} options={OPTIONS} onEdit={vi.fn()} onDelete={vi.fn()} onForget={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(within(await screen.findByRole('dialog')).getByText(text)).toBeTruthy()
  })
})

describe('PoolDialog', () => {
  it('has no Minimum field and explains Maximum and Reserve', () => {
    renderWithProviders(<PoolDialog open options={READY} onClose={vi.fn()} onSubmit={vi.fn()} />)
    expect(screen.queryByLabelText('Minimum')).toBeNull()
    expect(screen.getByText('Create all desktops up front')).toBeTruthy()
    expect(screen.getByText('Number of desktops the pool will never exceed.')).toBeTruthy()
    expect(screen.getByText('Free desktops kept ready for the next users.')).toBeTruthy()
  })

  it('sends a minimum of 0 for a new pool with the switch off', async () => {
    const onSubmit = vi.fn(async (_body: unknown) => null)
    renderWithProviders(<PoolDialog open options={READY} onClose={vi.fn()} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    fireEvent.change(screen.getByLabelText('Maximum'), { target: { value: '5' } })
    fireEvent.change(screen.getByLabelText('Spare'), { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ minSize: 0, maxSize: 5, spareCount: 1 })
  })

  it('makes the minimum follow the maximum while the switch is on, and locks the reserve', async () => {
    const onSubmit = vi.fn(async (_body: unknown) => null)
    renderWithProviders(<PoolDialog open options={READY} onClose={vi.fn()} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    fireEvent.click(screen.getByLabelText('Create all desktops up front'))
    fireEvent.change(screen.getByLabelText('Maximum'), { target: { value: '8' } })
    expect((screen.getByLabelText('Spare') as HTMLInputElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ minSize: 8, maxSize: 8 })
  })

  it('has no protocol to choose, and always the Windows account and the networks of a new pool', () => {
    renderWithProviders(<PoolDialog open options={READY} onClose={vi.fn()} onSubmit={vi.fn()} />)
    for (const name of ['RDP', 'noVNC', 'SPICE']) expect(screen.queryByRole('checkbox', { name })).toBeNull()
    expect(screen.queryByText('Protocols')).toBeNull()
    expect(screen.getByRole('radiogroup', { name: 'Windows account of the users' })).toBeTruthy()
    expect(screen.getByLabelText('Desktop networks')).toBeTruthy()
  })

  it('keeps the minimum of an existing pool when the switch is not touched', async () => {
    const onSubmit = vi.fn(async (_body: unknown) => null)
    renderWithProviders(<PoolDialog open pool={{ ...POOL, minSize: 3, maxSize: 4 }} options={OPTIONS} onClose={vi.fn()} onSubmit={onSubmit} />)
    expect((screen.getByLabelText('Create all desktops up front') as HTMLInputElement).checked).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ minSize: 3, maxSize: 4 })
  })

  it('caps the kept minimum when the maximum is lowered without touching the switch', async () => {
    const onSubmit = vi.fn(async (_body: unknown) => null)
    renderWithProviders(<PoolDialog open pool={{ ...POOL, minSize: 3, maxSize: 4 }} options={OPTIONS} onClose={vi.fn()} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByLabelText('Maximum'), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ minSize: 2, maxSize: 2 })
  })

  it('shows the switch on for an existing pool whose minimum equals its maximum', () => {
    renderWithProviders(<PoolDialog open pool={{ ...POOL, minSize: 4, maxSize: 4 }} options={OPTIONS} onClose={vi.fn()} onSubmit={vi.fn()} />)
    expect((screen.getByLabelText('Create all desktops up front') as HTMLInputElement).checked).toBe(true)
  })

  it('sends the pool with its template node, and no protocol', async () => {
    const onSubmit = vi.fn(async (_body: unknown) => null)
    renderWithProviders(<PoolDialog open options={READY} onClose={vi.fn()} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toStrictEqual({
      type: 'persistent', name: 'sales', connectionId: 'c1', vdcId: null, templateVmid: 28600, templateNode: 'pve1', namePattern: 'vdi-{n}',
      minSize: 0, maxSize: 5, spareCount: 1, maxConcurrentPerNode: 2, desktopNetworks: ['10.1.0.0/24'], enabled: true,
      idleMinutes: null, signOutMinutes: null, powerPolicy: 'none', allowRestart: true,
      clipboardToDesktop: true, clipboardFromDesktop: false, filesToDesktop: true, filesFromDesktop: false, printing: false, watermark: [],
    })
  })

  it('starts on the first cluster that has a template', async () => {
    const onSubmit = vi.fn(async (_body: unknown) => null)
    const options = { ...READY, connections: [{ id: 'c0', name: 'PVE-DR' }, ...OPTIONS.connections] }
    renderWithProviders(<PoolDialog open options={options} onClose={vi.fn()} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ connectionId: 'c1', templateVmid: 28600 })
  })

  it('shows the error the server answered', async () => {
    renderWithProviders(<PoolDialog open options={READY} onClose={vi.fn()} onSubmit={vi.fn(async () => 'name_taken')} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('A pool already has this name')).toBeTruthy()
  })
})

describe('PoolDialog desktop networks', () => {
  const field = () => screen.queryByLabelText('Desktop networks') as HTMLTextAreaElement | null
  const save = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
  const VDCS = {
    ...OPTIONS,
    connections: [],
    vdcs: [
      { id: 'v1', name: 'vDC 1', connectionId: 'c1', networks: ['10.7.0.0/24', '10.8.0.0/24'], proposedNetworks: [] as string[] },
      { id: 'v2', name: 'vDC 2', connectionId: 'c1', networks: ['10.9.0.0/24'], proposedNetworks: [] as string[] },
    ],
    templates: [
      { ...OPTIONS.templates[0], vdcId: 'v1' },
      { ...OPTIONS.templates[0], vdcId: 'v2', vmid: 28700 },
    ],
  }

  const open = (pool?: typeof POOL, options: React.ComponentProps<typeof PoolDialog>['options'] = OPTIONS) => {
    const onSubmit = vi.fn(async (_body: unknown) => null)
    renderWithProviders(<PoolDialog open pool={pool} options={options} onClose={vi.fn()} onSubmit={onSubmit} />)
    return onSubmit
  }
  const submitted = async (onSubmit: ReturnType<typeof open>) => {
    fireEvent.click(save())
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    return onSubmit.mock.calls[0][0]
  }

  it('are needed by a new pool, and sent one per line', async () => {
    const onSubmit = open()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    expect(field()!.value).toBe('')
    expect(screen.getByText(NETWORKS_HELP)).toBeTruthy()
    expect(save().disabled).toBe(true)
    fireEvent.change(field()!, { target: { value: ' 10.42.0.224/27\n\n2001:db8:1::/64, 10.43.0.0/24\n' } })
    expect(await submitted(onSubmit)).toMatchObject({ desktopNetworks: ['10.42.0.224/27', '2001:db8:1::/64', '10.43.0.0/24'] })
  })

  it('start with those proposed for the vDC, again after another one, and leave alone what was typed', () => {
    const allowed = {
      ...VDCS,
      allowedNetworks: ['10.0.0.0/8'],
      vdcs: [{ ...VDCS.vdcs[0], proposedNetworks: ['10.7.0.0/24', '10.8.0.0/24'] }, { ...VDCS.vdcs[1], proposedNetworks: ['10.9.0.0/24'] }],
    }
    const dialog = (options: typeof allowed | null) => <PoolDialog open options={options} onClose={vi.fn()} onSubmit={vi.fn()} />
    const take = (name: string) => {
      fireEvent.mouseDown(screen.getByRole('combobox', { name: 'vDC' }))
      fireEvent.click(screen.getByRole('option', { name }))
    }
    const { rerender } = renderWithProviders(dialog(null))
    rerender(dialog(allowed))
    expect(field()!.value).toBe('10.7.0.0/24\n10.8.0.0/24')
    fireEvent.change(field()!, { target: { value: '10.7.0.0/26' } })
    rerender(dialog({ ...allowed, vdcs: [...allowed.vdcs] }))
    expect(field()!.value).toBe('10.7.0.0/26')
    take('vDC 2')
    expect(field()!.value).toBe('10.9.0.0/24')
    fireEvent.change(field()!, { target: { value: '' } })
    rerender(dialog({ ...allowed, vdcs: [...allowed.vdcs] }))
    expect(field()!.value).toBe('')
    take('vDC 1')
    expect(field()!.value).toBe('10.7.0.0/24\n10.8.0.0/24')
  })

  it.each([
    ['nothing the provider allows is in the vDC', VDCS.vdcs[0].networks],
    ['the vDC has no subnet', []],
  ])('stay empty when %s', (_why, networks) => {
    open(undefined, { ...VDCS, allowedNetworks: ['192.168.0.0/24'], vdcs: [{ ...VDCS.vdcs[0], networks }] })
    expect(field()!.value).toBe('')
  })

  it.each([
    ['a customer with its own clusters', ['10.2.0.0/24', '10.3.0.0/24'], '10.2.0.0/24\n10.3.0.0/24'],
    ['the provider', [], ''],
  ])('start for %s with its allowed list', (_who, allowedNetworks, text) => {
    open(undefined, { ...OPTIONS, allowedNetworks })
    expect(field()!.value).toBe(text)
  })

  it('show those of the pool, and are not sent when something else is changed', async () => {
    const onSubmit = open({ ...POOL, desktopNetworks: ['10.42.0.224/27', '10.43.0.0/24'] })
    expect(field()!.value).toBe('10.42.0.224/27\n10.43.0.0/24')
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'renamed' } })
    const body = await submitted(onSubmit)
    expect(body).toMatchObject({ name: 'renamed' })
    expect(body).not.toHaveProperty('protocols')
    expect(body).not.toHaveProperty('desktopNetworks')
  })

  it('cannot be emptied', () => {
    open({ ...POOL, desktopNetworks: ['10.42.0.224/27'] })
    fireEvent.change(field()!, { target: { value: '' } })
    expect(save().disabled).toBe(true)
  })

  const list = (n: number) => Array.from({ length: n }, (_, i) => `10.7.${i}.0/24`)
  const proposing = (n: number) => ({ ...VDCS, vdcs: [{ ...VDCS.vdcs[0], networks: [...list(n), '10.99.0.0/24'], proposedNetworks: list(n) }] })

  it('suggest only what may be proposed, never a subnet the provider does not allow', () => {
    open(undefined, { ...VDCS, vdcs: [{ ...VDCS.vdcs[0], proposedNetworks: ['10.7.0.0/24'] }] })
    expect(field()!.placeholder).toBe('10.7.0.0/24')
    cleanup()
    // Nothing in common: the format given by the help is enough.
    open(undefined, VDCS)
    expect([field()!.value, field()!.placeholder]).toEqual(['', ''])
  })

  it.each([
    ['of a vDC', (n: number) => proposing(n)],
    ['of a customer with its own clusters', (n: number) => ({ ...OPTIONS, allowedNetworks: list(n) })],
  ])('are filled with the 16 %s, and left empty with 17, showing the first of them', (_who, options) => {
    open(undefined, options(16))
    expect(field()!.value).toBe(list(16).join('\n'))
    cleanup()
    open(undefined, options(17))
    // Cutting the list would choose for the administrator.
    expect(field()!.value).toBe('')
    expect(field()!.placeholder).toBe('10.7.0.0/24\n10.7.1.0/24\n10.7.2.0/24')
    expect(screen.queryByText('At most 16 networks per pool')).toBeNull()
    expect(field()!.getAttribute('aria-invalid')).toBe('false')
  })

  it('need a network with a subnet in the vDC, which the pool itself does not', () => {
    const needed = 'This vDC has no network with a subnet: create one before declaring networks here.'
    open(undefined, { ...VDCS, vdcs: [VDCS.vdcs[0], { ...VDCS.vdcs[1], networks: [] }] })
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    expect(screen.queryByText(needed)).toBeNull()
    fireEvent.mouseDown(screen.getByLabelText('vDC'))
    fireEvent.click(screen.getByRole('option', { name: 'vDC 2' }))
    expect(screen.getByText(needed)).toBeTruthy()
    expect(save().disabled).toBe(true)
  })

  it('refuses more than 16 networks and says so in the field', () => {
    const list = (n: number) => Array.from({ length: n }, (_, i) => `10.42.${i}.0/24`).join('\n')
    renderWithProviders(<PoolDialog open options={OPTIONS} onClose={vi.fn()} onSubmit={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    fireEvent.change(field()!, { target: { value: list(17) } })
    expect(screen.getByText('At most 16 networks per pool')).toBeTruthy()
    expect(field()!.getAttribute('aria-invalid')).toBe('true')
    expect(save().disabled).toBe(true)
    fireEvent.change(field()!, { target: { value: list(16) } })
    expect(screen.queryByText('At most 16 networks per pool')).toBeNull()
    expect(save().disabled).toBe(false)
  })

  it('words the refusals of the server', async () => {
    renderWithProviders(<PoolDialog open pool={{ ...POOL, desktopNetworks: ['10.0.0.0/8'] }} options={OPTIONS} onClose={vi.fn()} onSubmit={vi.fn(async () => 'network_too_wide')} />)
    fireEvent.click(save())
    expect(await screen.findByText('A network is too wide: /16 at most in IPv4, /48 in IPv6')).toBeTruthy()
  })
})

describe('PoolDialog of a pool made before RDP', () => {
  const open = (pool: React.ComponentProps<typeof PoolDialog>['pool'] = OLD_POOL, options: React.ComponentProps<typeof PoolDialog>['options'] = READY) => {
    const onSubmit = vi.fn(async (_body: unknown) => null)
    renderWithProviders(<PoolDialog open pool={pool} options={options} onClose={vi.fn()} onSubmit={onSubmit} />)
    return onSubmit
  }
  const sent = async (onSubmit: ReturnType<typeof open>) => {
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    return onSubmit.mock.calls[0][0]
  }
  const BODY = { name: 'sales', namePattern: 'vdi-sales-{n}', minSize: 2, maxSize: 5, spareCount: 1, maxConcurrentPerNode: 2, enabled: true }

  it('has nothing of RDP to set, and says what the mark in the table says', () => {
    open({ ...OLD_POOL, counts: { ...POOL.counts, total: 0 } }, { ...READY, domains: [{ id: 'dom1', name: 'Head office' }] })
    expect(screen.getByRole('alert').textContent).toBe(TO_PREPARE_HELP)
    expect(screen.queryByRole('radiogroup')).toBeNull()
    expect(screen.queryByLabelText('Desktop networks')).toBeNull()
    expect(screen.getByRole('dialog').textContent).not.toMatch(/licen[cs]e|takes several minutes/i)
  })

  it('renames and pauses it, sending no network, domain or protocol', async () => {
    const onSubmit = open()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'old sales' } })
    fireEvent.click(screen.getByLabelText('Active'))
    expect(await sent(onSubmit)).toStrictEqual({ ...BODY, name: 'old sales', enabled: false })
  })

  it('leaves alone what it has stored, with no desktop either', async () => {
    const onSubmit = open({ ...OLD_POOL, domainId: 'dom1', desktopNetworks: ['10.5.0.0/24'], counts: { ...POOL.counts, total: 0 } })
    expect(await sent(onSubmit)).toStrictEqual(BODY)
  })

  it('can still be saved when it offers RDP and its template is unknown, with nothing said of the template', () => {
    open({ ...POOL, templateVmid: 999 })
    expect(screen.queryByText(NEEDS_SYSTEM)).toBeNull()
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('asks nothing of its template', () => {
    open({ ...OLD_POOL, templateVmid: 999 })
    expect(screen.queryByText(NEEDS_SYSTEM)).toBeNull()
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('says nothing of the kind for an RDP pool, or for a new one', () => {
    open(POOL)
    expect(screen.queryByText(TO_PREPARE_HELP)).toBeNull()
    cleanup()
    open(null)
    expect(screen.queryByText(TO_PREPARE_HELP)).toBeNull()
  })
})

describe('PortalDialog', () => {
  it('refuses an empty key or no source, then sends the name, the key, the sources and the realms', async () => {
    const onSubmit = vi.fn(async (_b: unknown) => ({ ok: false as const, code: 'generic' }))
    renderWithProviders(<PortalDialog open realmsMissing={null} realms={CHOICES} broker={null} onClose={vi.fn()} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'hq' } })
    const pair = screen.getByRole('button', { name: 'Pair' }) as HTMLButtonElement
    expect(pair.disabled).toBe(true)
    fireEvent.click(pair)
    expect(onSubmit).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('Ed25519 public key'), { target: { value: '  AAAA  ' } })
    expect(pair.disabled).toBe(true)
    expect(screen.getByText(/At least one source is required/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Allowed sources'), { target: { value: '10.0.0.0/24, 192.168.1.5\n' } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'sso' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ name: 'hq', publicKey: 'AAAA', allowedCidrs: ['10.0.0.0/24', '192.168.1.5'], rdpSources: [], realmIds: ['r2'] }))
  })

  it('pairs without realm, saying that nobody can sign in through this portal yet', async () => {
    const onSubmit = vi.fn(async (_b: unknown) => ({ ok: false as const, code: 'realm_not_found' }))
    renderWithProviders(<PortalDialog open realmsMissing={null} realms={[]} broker={null} onClose={vi.fn()} onSubmit={onSubmit} />)
    expect(screen.getByRole('group', { name: 'Realms served', description: 'No realm: nobody can sign in through this portal yet.' })).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'hq' } })
    fireEvent.change(screen.getByLabelText('Ed25519 public key'), { target: { value: 'KEY' } })
    fireEvent.change(screen.getByLabelText('Allowed sources'), { target: { value: '10.0.0.0/24' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ name: 'hq', publicKey: 'KEY', allowedCidrs: ['10.0.0.0/24'], rdpSources: [], realmIds: [] }))
    expect(await screen.findByText('Realm not found')).toBeTruthy()
  })

  it('pairs once on a double click', () => {
    const onSubmit = vi.fn(() => new Promise<never>(() => {}))
    renderWithProviders(<PortalDialog open realmsMissing={null} realms={CHOICES} broker={null} onClose={vi.fn()} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'hq' } })
    fireEvent.change(screen.getByLabelText('Ed25519 public key'), { target: { value: 'KEY' } })
    fireEvent.change(screen.getByLabelText('Allowed sources'), { target: { value: '10.0.0.0/24' } })
    const pair = screen.getByRole('button', { name: 'Pair' })
    act(() => { pair.click(); pair.click() })
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('drops the note once a realm is chosen', () => {
    renderWithProviders(<PortalDialog open realmsMissing={null} realms={CHOICES} broker={null} onClose={vi.fn()} onSubmit={vi.fn()} />)
    expect(screen.getByText(/nobody can sign in/)).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox', { name: 'sso' }))
    expect(screen.queryByText(/nobody can sign in/)).toBeNull()
  })

  it.each([
    ['10.0.0.0/24 10.0.0/8', '"10.0.0/8" is neither a CIDR nor an IP address'],
    ['10.0.0.0/33', '"10.0.0.0/33" is neither a CIDR nor an IP address'],
    ['portal.lan', '"portal.lan" is neither a CIDR nor an IP address'],
    ['10.0.0.0/8, 0.0.0.0/0', '"0.0.0.0/0" lets any address in: declare a narrower network'],
    ['::/0', '"::/0" lets any address in: declare a narrower network'],
    ['::ffff:10.0.0.0/104', '"::ffff:10.0.0.0/104" is an IPv4 network written in IPv6: write it in IPv4'],
    ['::ffff:0:0/96', '"::ffff:0:0/96" is an IPv4 network written in IPv6: write it in IPv4'],
    ['0:0:0:0:0:FFFF:a00:0/120', '"0:0:0:0:0:FFFF:a00:0/120" is an IPv4 network written in IPv6: write it in IPv4'],
    [Array.from({ length: 65 }, (_, i) => `10.0.0.${i}`).join('\n'), 'At most 64 sources per portal'],
  ])('refuses the sources %j on the field, before sending', (typed, message) => {
    const onSubmit = vi.fn()
    renderWithProviders(<PortalDialog open realmsMissing={null} realms={CHOICES} broker={null} onClose={vi.fn()} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'hq' } })
    fireEvent.change(screen.getByLabelText('Ed25519 public key'), { target: { value: 'KEY' } })
    const field = screen.getByRole('textbox', { name: 'Allowed sources' })
    fireEvent.change(field, { target: { value: typed } })
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByRole('textbox', { name: 'Allowed sources', description: message })).toBe(field)
    expect((screen.getByRole('button', { name: 'Pair' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(field, { target: { value: '10.0.0.0/8\n2001:db8::/48, 2001:db8::7 192.168.1.5 ::ffff:10.0.0.5' } })
    expect(field.getAttribute('aria-invalid')).toBe('false')
    expect((screen.getByRole('button', { name: 'Pair' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('shows the server refusal of a bad key', async () => {
    renderWithProviders(<PortalDialog open realmsMissing={null} realms={CHOICES} broker={null} onClose={vi.fn()} onSubmit={vi.fn(async () => ({ ok: false as const, code: 'bad_public_key' }))} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'hq' } })
    fireEvent.change(screen.getByLabelText('Ed25519 public key'), { target: { value: 'nope' } })
    fireEvent.change(screen.getByLabelText('Allowed sources'), { target: { value: '10.0.0.0/24' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }))
    expect(await screen.findByText('Not a valid Ed25519 public key')).toBeTruthy()
  })

  it('after pairing, shows the broker block of the portal configuration, ready to paste', async () => {
    const writeText = vi.fn(async () => undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    const portal = { id: '0b6f3c1e-2a4d-4f7b-9c1d-5e8a7b6c4d3e', name: 'hq', publicKey: 'k', allowedCidrs: [], enabled: true, lastSeenAt: null, lastVersion: null, loginMessage: null, supportText: null, supportUrl: null, createdAt: '', realms: [] as { id: string; name: string }[] }
    const onClose = vi.fn()
    renderWithProviders(<PortalDialog open realmsMissing={null} realms={CHOICES} broker={{ url: 'https://pxc.example:8643', fingerprint: 'ab'.repeat(32) }} onClose={onClose} onSubmit={vi.fn(async () => ({ ok: true as const, portal }))} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'hq' } })
    fireEvent.change(screen.getByLabelText('Ed25519 public key'), { target: { value: 'KEY' } })
    fireEvent.change(screen.getByLabelText('Allowed sources'), { target: { value: '10.0.0.0/24' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }))
    expect(await screen.findByText('Portal paired')).toBeTruthy()
    const yaml = `broker:\n  url: "https://pxc.example:8643"\n  fingerprint: "${'ab'.repeat(32)}"\n  portal_id: "${portal.id}"\n`
    expect(screen.getByTestId('vdi-paired-yaml').textContent).toBe(yaml)
    expect(screen.getByTestId('vdi-paired-portal-id').textContent).toBe(portal.id)
    expect(screen.getByText(/within 30 seconds/)).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Copy the block' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(yaml))
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(onClose).toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('says the address assumes 8643 when the broker port is not set', async () => {
    const portal = { id: 'p-1', name: 'hq', publicKey: 'k', allowedCidrs: [], enabled: true, lastSeenAt: null, lastVersion: null, loginMessage: null, supportText: null, supportUrl: null, createdAt: '', realms: [] as { id: string; name: string }[] }
    renderWithProviders(<PortalDialog open realmsMissing={null} realms={CHOICES} broker={{ url: null, fingerprint: 'cd'.repeat(32) }} onClose={vi.fn()} onSubmit={vi.fn(async () => ({ ok: true as const, portal }))} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'hq' } })
    fireEvent.change(screen.getByLabelText('Ed25519 public key'), { target: { value: 'KEY' } })
    fireEvent.change(screen.getByLabelText('Allowed sources'), { target: { value: '10.0.0.0/24' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }))
    expect(await screen.findByText(/the address assumes 8643/)).toBeTruthy()
    expect(screen.getByTestId('vdi-paired-yaml').textContent).toContain(`url: "https://${window.location.hostname}:8643"`)
  })
})

describe('PortalsTab settings', () => {
  const portal = { id: 'pa', name: 'hq', publicKey: 'k', allowedCidrs: [], enabled: true, lastSeenAt: null, lastVersion: null, loginMessage: 'Hello', supportText: null, supportUrl: null, createdAt: '', realms: [] as { id: string; name: string }[] }
  const tabProps = { broker: null, portals: [portal], realms: REALMS, onPair: vi.fn(), onToggle: vi.fn(), onRevoke: vi.fn() }

  it('edits the support contact of a portal without sources and sends only what changed', async () => {
    const onSettings = vi.fn(async (_p: unknown, _b: unknown) => null)
    renderWithProviders(<PortalsTab {...tabProps} onSettings={onSettings} />)
    fireEvent.click(within(screen.getByTestId('vdi-portal-pa')).getByRole('button', { name: 'Settings' }))
    const dialog = await screen.findByRole('dialog')
    expect((within(dialog).getByLabelText('Sign-in message') as HTMLTextAreaElement).value).toBe('Hello')
    fireEvent.change(within(dialog).getByLabelText('Support contact'), { target: { value: ' IT desk ' } })
    fireEvent.change(within(dialog).getByLabelText('Support link'), { target: { value: 'https://help.example.com' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSettings).toHaveBeenCalledWith(portal, { supportText: 'IT desk', supportUrl: 'https://help.example.com' }))
  })

  const served = { ...portal, allowedCidrs: ['10.0.0.0/24'], realms: [{ id: 'r1', name: 'corp' }, { id: 'r2', name: 'sso' }] }
  const openSettings = async (row: VdiPortalRow, onSettings = vi.fn(async (_p: unknown, _b: unknown) => null as string | null), realms: VdiRealmRow[] | 'loading' | 'error' = REALMS) => {
    const view = renderWithProviders(<PortalsTab {...tabProps} portals={[row]} realms={realms} onSettings={onSettings} />)
    fireEvent.click(within(screen.getByTestId('vdi-portal-pa')).getByRole('button', { name: 'Settings' }))
    const dialog = await screen.findByRole('dialog')
    return { ...view, onSettings, dialog: within(dialog), save: within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement }
  }
  const box = (dialog: ReturnType<typeof within>, name: string) => dialog.getByRole('checkbox', { name }) as HTMLInputElement

  it('starts from the sources and realms of the portal, and sends nothing when nothing changed', async () => {
    const { dialog, save, onSettings } = await openSettings(served)
    expect((dialog.getByLabelText('Allowed sources') as HTMLTextAreaElement).value).toBe('10.0.0.0/24')
    expect(['corp · Provider', 'sso', 'corp · MSP'].map(n => box(dialog, n).checked)).toEqual([true, true, false])
    fireEvent.click(save)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(onSettings).not.toHaveBeenCalled()
  })

  it('edits the sources and attaches a realm without asking', async () => {
    const { dialog, save, onSettings } = await openSettings(served)
    fireEvent.change(dialog.getByLabelText('Allowed sources'), { target: { value: '10.0.0.0/24\n10.1.0.0/24' } })
    fireEvent.click(box(dialog, 'corp · MSP'))
    fireEvent.click(save)
    await waitFor(() => expect(onSettings).toHaveBeenCalledWith(served, { allowedCidrs: ['10.0.0.0/24', '10.1.0.0/24'], realmIds: ['r1', 'r2', 'r3'] }))
  })

  it('takes the addresses the desktops see the portal come from, and says who keeps them without effect', async () => {
    const { dialog, save, onSettings, unmount } = await openSettings(served)
    const field = dialog.getByLabelText('Portal addresses seen by the desktops')
    fireEvent.change(field, { target: { value: 'nope' } })
    expect(save.disabled).toBe(true)
    fireEvent.change(field, { target: { value: '10.77.0.1' } })
    expect(dialog.queryByText(/^No effect/)).toBeNull()
    fireEvent.click(save)
    await waitFor(() => expect(onSettings).toHaveBeenCalledWith(served, { rdpSources: ['10.77.0.1'] }))
    unmount()

    const others = [{ ...portal, id: 'pb', name: 'lab' }, { ...portal, id: 'pc', name: 'off', enabled: false }, { ...portal, id: 'pd', name: 'dr', rdpSources: ['10.0.0.9/32'] }]
    renderWithProviders(<PortalsTab {...tabProps} portals={[{ ...served, rdpSources: ['10.77.0.1/32'] }, ...others]} onSettings={onSettings} />)
    fireEvent.click(within(screen.getByTestId('vdi-portal-pa')).getByRole('button', { name: 'Settings' }))
    expect(await screen.findByText('No effect as long as lab has no address here.')).toBeTruthy()
    const opens = 'Empty: every desktop can be reached from anywhere again.'
    expect(screen.queryByText(opens)).toBeNull()
    fireEvent.change(screen.getByLabelText('Portal addresses seen by the desktops'), { target: { value: '' } })
    expect(screen.getByText(opens)).toBeTruthy()
  })

  it('asks before it detaches a realm, naming it and saying that its open sessions close', async () => {
    const { dialog, save, onSettings } = await openSettings(served)
    fireEvent.click(box(dialog, 'corp · Provider'))
    fireEvent.click(save)
    const confirm = within(await screen.findByRole('dialog', { name: 'Detach corp · Provider' }))
    expect(confirm.getByText('The open sessions of this realm through this portal will be closed.')).toBeTruthy()
    expect(onSettings).not.toHaveBeenCalled()
    fireEvent.click(confirm.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /^Detach/ })).toBeNull())
    expect(onSettings).not.toHaveBeenCalled()
    expect(box(dialog, 'corp · Provider').checked).toBe(false)
    fireEvent.click(box(dialog, 'sso'))
    fireEvent.click(save)
    const both = within(await screen.findByRole('dialog', { name: 'Detach corp · Provider, sso' }))
    expect(both.getByText('The open sessions of these realms through this portal will be closed.')).toBeTruthy()
    fireEvent.click(both.getByRole('button', { name: 'Detach' }))
    await waitFor(() => expect(onSettings).toHaveBeenCalledWith(served, { realmIds: [] }))
    expect(onSettings).toHaveBeenCalledTimes(1)
  })

  it('does not ask for a realm ticked then unticked, that was never attached', async () => {
    const { dialog, save, onSettings } = await openSettings(served)
    fireEvent.click(box(dialog, 'corp · MSP'))
    fireEvent.click(box(dialog, 'corp · MSP'))
    fireEvent.change(dialog.getByLabelText('Sign-in message'), { target: { value: 'Bye' } })
    fireEvent.click(save)
    await waitFor(() => expect(onSettings).toHaveBeenCalledWith(served, { loginMessage: 'Bye' }))
  })

  /** A save that waits for its answer. */
  const pending = () => {
    let answer = (_code: string | null) => {}
    const onSettings = vi.fn((_p: unknown, _b: unknown) => new Promise<string | null>(resolve => { answer = resolve }))
    return { onSettings, answer: async (code: string | null) => { await act(async () => answer(code)) } }
  }

  it('keeps a realm attached by someone else while the detach of another one is being confirmed', async () => {
    const { dialog, save, onSettings, rerender } = await openSettings({ ...served, realms: [{ id: 'r1', name: 'corp' }] })
    fireEvent.click(box(dialog, 'corp · Provider'))
    fireEvent.click(save)
    const confirm = within(await screen.findByRole('dialog', { name: 'Detach corp · Provider' }))
    rerender(<PortalsTab {...tabProps} portals={[served]} onSettings={onSettings} />)
    fireEvent.click(confirm.getByRole('button', { name: 'Detach' }))
    await waitFor(() => expect(onSettings).toHaveBeenCalledWith(served, { realmIds: ['r2'] }))
  })

  it('does not attach again a realm detached by someone else since the dialog opened, nor ask about it', async () => {
    const { dialog, save, onSettings, rerender } = await openSettings(served)
    const now = { ...served, realms: [{ id: 'r1', name: 'corp' }] }
    rerender(<PortalsTab {...tabProps} portals={[now]} onSettings={onSettings} />)
    fireEvent.click(box(dialog, 'corp · MSP'))
    fireEvent.click(save)
    await waitFor(() => expect(onSettings).toHaveBeenCalledWith(now, { realmIds: ['r1', 'r3'] }))
  })

  it('attaches a realm beside the one someone else attached meanwhile, without asking', async () => {
    const { dialog, save, onSettings, rerender } = await openSettings({ ...served, realms: [{ id: 'r1', name: 'corp' }] })
    rerender(<PortalsTab {...tabProps} portals={[served]} onSettings={onSettings} />)
    fireEvent.click(box(dialog, 'corp · MSP'))
    fireEvent.click(save)
    await waitFor(() => expect(onSettings).toHaveBeenCalledWith(served, { realmIds: ['r1', 'r2', 'r3'] }))
  })

  it('asks and sends nothing when someone else already detached the realm', async () => {
    const { dialog, save, onSettings, rerender } = await openSettings(served)
    fireEvent.click(box(dialog, 'sso'))
    rerender(<PortalsTab {...tabProps} portals={[{ ...served, realms: [{ id: 'r1', name: 'corp' }] }]} onSettings={onSettings} />)
    fireEvent.click(save)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(onSettings).not.toHaveBeenCalled()
  })

  it('sends the change once on a double click, on Detach as on Save', async () => {
    const twice = (button: HTMLElement) => act(() => { button.click(); button.click() })
    const first = pending()
    const { dialog, save, unmount } = await openSettings(served, first.onSettings)
    fireEvent.click(box(dialog, 'sso'))
    fireEvent.click(save)
    const detach = within(await screen.findByRole('dialog', { name: 'Detach sso' })).getByRole('button', { name: 'Detach' }) as HTMLButtonElement
    twice(detach)
    expect(detach.disabled).toBe(true)
    // Refused at once, while the confirmation still fades out: that button must not send it again.
    await first.answer('generic')
    fireEvent.click(detach)
    expect(first.onSettings).toHaveBeenCalledTimes(1)
    unmount()
    const second = pending()
    const again = await openSettings(served, second.onSettings)
    fireEvent.change(again.dialog.getByLabelText('Sign-in message'), { target: { value: 'Bye' } })
    twice(again.save)
    expect(second.onSettings).toHaveBeenCalledTimes(1)
  })

  it('keeps the names in the confirmation while it closes', async () => {
    const { dialog, save } = await openSettings(served)
    fireEvent.click(box(dialog, 'corp · Provider'))
    fireEvent.click(box(dialog, 'sso'))
    fireEvent.click(save)
    const confirm = await screen.findByRole('dialog', { name: 'Detach corp · Provider, sso' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    expect(confirm.isConnected).toBe(true)
    expect(within(confirm).getByText('Detach corp · Provider, sso')).toBeTruthy()
    expect(within(confirm).getByText(/of these realms/)).toBeTruthy()
  })

  it.each([null, 'generic'])('leaves the dialog of another portal alone when the answer %j to the first one comes late', async (code) => {
    const { onSettings, answer } = pending()
    renderWithProviders(<PortalsTab {...tabProps} portals={[served, { ...served, id: 'pb', name: 'lab' }]} onSettings={onSettings} />)
    const open = async (id: string) => {
      fireEvent.click(within(screen.getByTestId(`vdi-portal-${id}`)).getByRole('button', { name: 'Settings' }))
      return within(await screen.findByRole('dialog'))
    }
    const first = await open('pa')
    fireEvent.change(first.getByLabelText('Sign-in message'), { target: { value: 'Bye' } })
    fireEvent.click(first.getByRole('button', { name: 'Save' }))
    fireEvent.click(first.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const other = await open('pb')
    await answer(code)
    expect(other.getByText('Portal settings: lab')).toBeTruthy()
    expect(other.queryByRole('alert')).toBeNull()
    fireEvent.change(other.getByLabelText('Sign-in message'), { target: { value: 'Hi' } })
    fireEvent.click(other.getByRole('button', { name: 'Save' }))
    expect(onSettings).toHaveBeenCalledTimes(2)
    await answer(null)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('shows the attached realms even when the list of realms could not be read, and says so', async () => {
    const { dialog } = await openSettings(served, undefined, 'error')
    expect(['corp', 'sso'].map(n => box(dialog, n).checked)).toEqual([true, true])
    expect(dialog.getByRole('group', { name: 'Realms served', description: 'The list of realms could not be read.' })).toBeTruthy()
  })

  it('tells apart attached realms of the same name that the list does not know, by their id', async () => {
    const { dialog } = await openSettings({ ...served, realms: [{ id: 'r1', name: 'corp' }, { id: 'r9', name: 'corp' }, { id: 'r8', name: 'sso' }] }, undefined, REALMS.slice(0, 1))
    expect(['corp · Provider', 'corp · r9', 'sso'].map(n => box(dialog, n).checked)).toEqual([true, true, true])
    expect(screen.getByText('corp · Provider, corp · r9, sso')).toBeTruthy()
  })

  it('says that a portal has no source, and refuses to empty the sources of another', async () => {
    const { dialog, unmount } = await openSettings(portal)
    expect(dialog.getByRole('textbox', { name: 'Allowed sources', description: 'No source: the portal is refused' }).getAttribute('aria-invalid')).toBe('true')
    unmount()
    const other = await openSettings(served)
    fireEvent.change(other.dialog.getByLabelText('Allowed sources'), { target: { value: ' ' } })
    expect(other.dialog.getByLabelText('Allowed sources').getAttribute('aria-invalid')).toBe('true')
    expect(other.save.disabled).toBe(true)
  })

  it('leaves a stored /0 source alone, and refuses it as soon as the sources change', async () => {
    const wide = { ...portal, allowedCidrs: ['0.0.0.0/0'] }
    const { dialog, save, onSettings } = await openSettings(wide)
    expect(dialog.getByText('Any address accepted')).toBeTruthy()
    fireEvent.change(dialog.getByLabelText('Allowed sources'), { target: { value: '0.0.0.0/0 10.0.0.0/8' } })
    expect(save.disabled).toBe(true)
    fireEvent.change(dialog.getByLabelText('Allowed sources'), { target: { value: '0.0.0.0/0' } })
    fireEvent.change(dialog.getByLabelText('Sign-in message'), { target: { value: 'Bye' } })
    fireEvent.click(save)
    await waitFor(() => expect(onSettings).toHaveBeenCalledWith(wide, { loginMessage: 'Bye' }))
  })

  it('refuses a support link that is not https before sending anything', async () => {
    const onSettings = vi.fn(async (_p: unknown, _b: unknown) => null)
    renderWithProviders(<PortalsTab {...tabProps} onSettings={onSettings} />)
    fireEvent.click(within(screen.getByTestId('vdi-portal-pa')).getByRole('button', { name: 'Settings' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Support link'), { target: { value: 'http://help.example.com' } })
    expect((within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    expect(within(dialog).getByText('The support link must be an https:// address.')).toBeTruthy()
    expect(onSettings).not.toHaveBeenCalled()
  })
})

describe('PortalsTab settings refresh', () => {
  const base = { id: 'pa', name: 'hq', publicKey: 'k', allowedCidrs: [], enabled: true, lastSeenAt: null, lastVersion: null, loginMessage: 'Hello', supportText: null, supportUrl: null, createdAt: '', realms: [] as { id: string; name: string }[] }

  it('keeps what the admin typed when the list refreshes the portal row', async () => {
    const props = { broker: null, realms: REALMS, onPair: vi.fn(), onToggle: vi.fn(), onRevoke: vi.fn(), onSettings: vi.fn(async () => null) }
    const { rerender } = renderWithProviders(<PortalsTab {...props} portals={[base]} />)
    fireEvent.click(within(screen.getByTestId('vdi-portal-pa')).getByRole('button', { name: 'Settings' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Sign-in message'), { target: { value: 'Maintenance on Sunday' } })
    rerender(<PortalsTab {...props} portals={[{ ...base, lastSeenAt: new Date().toISOString() }]} />)
    expect((within(screen.getByRole('dialog')).getByLabelText('Sign-in message') as HTMLTextAreaElement).value).toBe('Maintenance on Sunday')
  })

  it('flags an upper-case scheme in the support link', async () => {
    const props = { broker: null, realms: REALMS, onPair: vi.fn(), onToggle: vi.fn(), onRevoke: vi.fn(), onSettings: vi.fn(async () => null) }
    renderWithProviders(<PortalsTab {...props} portals={[base]} />)
    fireEvent.click(within(screen.getByTestId('vdi-portal-pa')).getByRole('button', { name: 'Settings' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Support link'), { target: { value: 'HTTPS://help.example.com' } })
    expect((within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('PortalsTab', () => {
  const broker = { fingerprint: 'ab12'.repeat(16), port: 11443, listener: 'active' as const, lastConfigAt: null }
  const now = Date.now()
  // The clock stays where the dates were taken: a slow run does not make them older.
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now }) })
  afterEach(() => { vi.useRealTimers() })
  const portals = [
    { id: 'pa', name: 'hq', publicKey: 'k', allowedCidrs: ['10.0.0.0/24'], enabled: true, lastSeenAt: new Date(now - 10_000).toISOString(), lastVersion: '1.2.0', loginMessage: null, supportText: null, supportUrl: null, createdAt: '', realms: [{ id: 'r1', name: 'corp' }, { id: 'r2', name: 'sso' }] },
    { id: 'pb', name: 'lab', publicKey: 'k', allowedCidrs: [], enabled: true, lastSeenAt: null, lastVersion: null, loginMessage: null, supportText: null, supportUrl: null, createdAt: '', realms: [] as { id: string; name: string }[] },
    { id: 'pc', name: 'dr', publicKey: 'k', allowedCidrs: ['10.1.0.0/16'], enabled: true, lastSeenAt: new Date(now - 7 * 60_000).toISOString(), lastVersion: '1.1.0', loginMessage: null, supportText: null, supportUrl: null, createdAt: '', realms: [] as { id: string; name: string }[] },
  ]
  const props = { broker, portals, realms: REALMS, onPair: vi.fn(async () => ({ ok: false as const, code: 'generic' })), onSettings: vi.fn(async () => null), onToggle: vi.fn(), onRevoke: vi.fn() }

  it('shows the broker address and its fingerprint, and copies the fingerprint', async () => {
    const writeText = vi.fn(async () => undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    renderWithProviders(<PortalsTab {...props} />)
    expect(screen.getByTestId('vdi-broker-url').textContent).toBe(`https://${window.location.hostname}:11443`)
    expect(screen.getByTestId('vdi-broker-fingerprint').textContent).toBe(broker.fingerprint)
    expect(screen.getByText('Listening')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(broker.fingerprint))
    vi.unstubAllGlobals()
  })

  it('lists the portals with their state, version, sources and realms, and says which have none', () => {
    renderWithProviders(<PortalsTab {...props} />)
    const row = (id: string) => within(screen.getByTestId(`vdi-portal-${id}`))
    expect(row('pa').getByText('Active')).toBeTruthy()
    expect(row('pa').getByText('1.2.0')).toBeTruthy()
    expect(row('pa').getByText('10.0.0.0/24')).toBeTruthy()
    expect(row('pb').getByText('Never seen')).toBeTruthy()
    expect(row('pa').getByText('corp · Provider, sso')).toBeTruthy()
    const { palette } = createTheme()
    const color = (el: HTMLElement) => rgbToHex(getComputedStyle(el).color)
    expect(color(row('pb').getByText('No source: the portal is refused'))).toBe(palette.error.dark)
    expect(color(row('pb').getByText('No realm'))).toBe(palette.warning.dark)
    expect(row('pc').getByText('Seen 7 min ago')).toBeTruthy()
  })

  it('warns about a portal whose stored sources let any address in', () => {
    renderWithProviders(<PortalsTab {...props} portals={[{ ...portals[0], allowedCidrs: ['10.0.0.0/8', '::/0'] }]} />)
    const text = screen.getByText('Any address accepted')
    expect(rgbToHex(getComputedStyle(text).color)).toBe(createTheme().palette.warning.dark)
    expect(text.getAttribute('title')).toBe('Any address accepted · 10.0.0.0/8, ::/0')
  })

  it('disables a portal at once and revokes only after the confirmation', async () => {
    const onToggle = vi.fn()
    const onRevoke = vi.fn()
    renderWithProviders(<PortalsTab {...props} onToggle={onToggle} onRevoke={onRevoke} />)
    fireEvent.click(within(screen.getByTestId('vdi-portal-pa')).getByRole('button', { name: 'Disable' }))
    expect(onToggle).toHaveBeenCalledWith(portals[0])
    fireEvent.click(within(screen.getByTestId('vdi-portal-pa')).getByRole('button', { name: 'Revoke' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Revoke hq')).toBeTruthy()
    expect(onRevoke).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke' }))
    expect(onRevoke).toHaveBeenCalledWith(portals[0])
  })

  it('shows the id of each portal, the portal_id of its configuration, with a copy button', async () => {
    const writeText = vi.fn(async () => undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    renderWithProviders(<PortalsTab {...props} />)
    const row = within(screen.getByTestId('vdi-portal-pb'))
    expect(row.getByText('pb')).toBeTruthy()
    fireEvent.click(row.getByRole('button', { name: 'Copy the portal id' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('pb'))
    vi.unstubAllGlobals()
  })

  it('offers the realms of every tenant as checkboxes, with the tenant of those that share a name', async () => {
    renderWithProviders(<PortalsTab {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }))
    const group = within(await screen.findByRole('group', { name: 'Realms served' }))
    const boxes = group.getAllByRole('checkbox') as HTMLInputElement[]
    expect(boxes.map(b => b.checked)).toEqual([false, false, false])
    for (const name of ['corp · MSP', 'corp · Provider', 'sso']) expect(group.getByRole('checkbox', { name })).toBeTruthy()
  })

  it('pairs from the modal', async () => {
    const onPair = vi.fn(async (_b: unknown) => ({ ok: true as const, portal: { ...portals[1], id: 'p-new', name: 'new' } }))
    renderWithProviders(<PortalsTab {...props} onPair={onPair} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'new' } })
    fireEvent.change(within(dialog).getByLabelText('Ed25519 public key'), { target: { value: 'KEY' } })
    fireEvent.change(within(dialog).getByLabelText('Allowed sources'), { target: { value: '10.0.0.0/24' } })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'corp · MSP' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Pair' }))
    await waitFor(() => expect(onPair).toHaveBeenCalledWith({ name: 'new', publicKey: 'KEY', allowedCidrs: ['10.0.0.0/24'], rdpSources: [], realmIds: ['r3'] }))
    expect(await within(dialog).findByText('Portal paired')).toBeTruthy()
    expect(within(dialog).getByTestId('vdi-paired-yaml').textContent).toContain(`url: "https://${window.location.hostname}:11443"`)
    expect(within(dialog).getByTestId('vdi-paired-yaml').textContent).toContain('portal_id: "p-new"')
  })
})

describe('RealmsList', () => {
  const realms = [
    { id: 'r1', tenantId: 'default', kind: 'ldap' as const, name: 'corp', enabled: true, emailsVerified: false, userCount: 42, portalCount: 2, portals: [{ id: 'pa', name: 'hq' }, { id: 'pb', name: 'lab' }], createdAt: '' },
    { id: 'r2', tenantId: 'default', kind: 'oidc' as const, name: 'sso', enabled: false, emailsVerified: false, userCount: 0, portalCount: 0, portals: [], createdAt: '' },
  ]
  const base = () => ({
    realms, tenants: [{ id: 'default', name: 'Provider' }, { id: 'msp', name: 'MSP' }], tenantId: 'default', onTenant: vi.fn(),
    onCreate: vi.fn(async (_b: unknown) => null as string | null), onUpdate: vi.fn(async (_r: unknown, _b: unknown) => null as string | null), onDelete: vi.fn(async (_r: unknown) => null as string | null),
  })

  it('lists the realms with their id, type, tenant, number of users and whether they are disabled', async () => {
    const writeText = vi.fn(async () => undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    renderWithProviders(<RealmsList {...base()} />)
    const row = within(screen.getByTestId('vdi-realm-r1'))
    expect(row.getByText('corp')).toBeTruthy()
    expect(row.getByText('r1')).toBeTruthy()
    expect(row.getByText('LDAP')).toBeTruthy()
    expect(row.getByText('Provider')).toBeTruthy()
    expect(row.getByText('42')).toBeTruthy()
    expect(within(screen.getByTestId('vdi-realm-r2')).getByText('Disabled')).toBeTruthy()
    fireEvent.click(row.getByRole('button', { name: 'Copy the realm id' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('r1'))
    vi.unstubAllGlobals()
  })

  it('shows the portals that serve each realm to the provider, and says when none does', () => {
    renderWithProviders(<RealmsList {...base()} />)
    expect(within(screen.getByTestId('vdi-realm-r1')).getByText('hq, lab')).toBeTruthy()
    const none = within(screen.getByTestId('vdi-realm-r2')).getByText('Served by no portal')
    expect(rgbToHex(getComputedStyle(none).color)).toBe(createTheme().palette.warning.dark)
  })

  it('shows a tenant how many portals serve each realm, without a name', () => {
    renderWithProviders(<RealmsList {...base()} realms={realms.map(({ portals: _portals, ...r }) => r)} />)
    expect(screen.getByRole('columnheader', { name: 'Portals' })).toBeTruthy()
    expect(within(screen.getByTestId('vdi-realm-r1')).getByText('2')).toBeTruthy()
    expect(within(screen.getByTestId('vdi-realm-r2')).getByText('Served by no portal')).toBeTruthy()
  })

  it('offers the tenant picker only when there is a choice', () => {
    const { unmount } = renderWithProviders(<RealmsList {...base()} />)
    expect(screen.getByLabelText('Tenant')).toBeTruthy()
    unmount()
    renderWithProviders(<RealmsList {...base()} tenants={[{ id: 'msp', name: 'MSP' }]} tenantId='msp' />)
    expect(screen.queryByLabelText('Tenant')).toBeNull()
  })

  it('creates a realm with its name, type and state, and shows a name already taken', async () => {
    const p = base()
    p.onCreate.mockResolvedValueOnce('name_taken')
    renderWithProviders(<RealmsList {...p} />)
    fireEvent.click(screen.getByRole('button', { name: 'New realm' }))
    const dialog = await screen.findByRole('dialog')
    const save = within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: ' corp-sso ' } })
    fireEvent.mouseDown(within(dialog).getByLabelText('Type'))
    fireEvent.click(await screen.findByRole('option', { name: 'OIDC' }))
    fireEvent.click(save)
    expect(await within(dialog).findByText('A realm of this tenant already has this name')).toBeTruthy()
    expect(p.onCreate).toHaveBeenCalledWith({ name: 'corp-sso', kind: 'oidc', enabled: true, emailsVerified: false })
    fireEvent.click(within(dialog).getByRole('switch', { name: 'Enabled' }))
    fireEvent.click(within(dialog).getByRole('switch', { name: 'Recognise the Windows account by email address' }))
    fireEvent.click(save)
    await waitFor(() => expect(p.onCreate).toHaveBeenLastCalledWith({ name: 'corp-sso', kind: 'oidc', enabled: false, emailsVerified: true }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('edits the name and the state of a realm, its type staying fixed', async () => {
    const p = base()
    renderWithProviders(<RealmsList {...p} />)
    fireEvent.click(within(screen.getByTestId('vdi-realm-r1')).getByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Edit corp')).toBeTruthy()
    expect((within(dialog).getByLabelText('Name') as HTMLInputElement).value).toBe('corp')
    expect(within(dialog).getByLabelText('Type').getAttribute('aria-disabled')).toBe('true')
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'corp-ad' } })
    fireEvent.click(within(dialog).getByRole('switch', { name: 'Enabled' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(p.onUpdate).toHaveBeenCalledWith(realms[0], { name: 'corp-ad', enabled: false, emailsVerified: false }))
  })

  it('deletes a realm only after a confirmation that says its users and their history go, and shows a realm in use', async () => {
    const p = base()
    p.onDelete.mockResolvedValueOnce('realm_in_use')
    renderWithProviders(<RealmsList {...p} />)
    fireEvent.click(within(screen.getByTestId('vdi-realm-r1')).getByRole('button', { name: 'Delete' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Delete corp')).toBeTruthy()
    expect(within(dialog).getByText(/desktop users \(42\) are deleted with it/)).toBeTruthy()
    expect(within(dialog).getByText(/session history/)).toBeTruthy()
    expect(p.onDelete).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(await within(dialog).findByText('A user of this realm still has a desktop')).toBeTruthy()
    expect(p.onDelete).toHaveBeenCalledWith(realms[0])
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})

describe('DesktopsTable', () => {
  const desktops = [
    { id: 'd1', poolId: 'p1', vmid: 121, node: 'pve1', name: 'vdi-sales-1', state: 'ready', power: 'stopped', assignedVdiUserId: null, assignedVdiUser: null, lastSessionEndAt: null, error: null, createdAt: '', rdpReady: true },
    { id: 'd2', poolId: 'p1', vmid: 122, node: 'pve1', name: 'vdi-sales-2', state: 'error', power: 'unknown', assignedVdiUserId: null, assignedVdiUser: null, lastSessionEndAt: null, error: 'vm_missing', createdAt: '' },
  ]

  it('lists each desktop on one line with its state and why it failed', () => {
    renderWithProviders(<DesktopsTable desktops={desktops} vdiUsers={OPTIONS.vdiUsers} onAction={vi.fn()} />)
    expect(screen.getByText('vdi-sales-1')).toBeTruthy()
    expect(screen.getByText('#121')).toBeTruthy()
    expect(screen.getByText('Free')).toBeTruthy()
    expect(within(screen.getByTestId('vdi-desktop-d2-state')).getByText('The VM is gone from Proxmox')).toBeTruthy()
  })

  it('says that the rules of its pool are not applied to a desktop that does not answer', () => {
    renderWithProviders(<DesktopsTable desktops={[{ ...desktops[0], ruleError: 'agent_silent' }]} vdiUsers={OPTIONS.vdiUsers} rdp onAction={vi.fn()} />)
    expect(within(screen.getByTestId('vdi-desktop-d1')).getByText(/^The desktop does not answer: the session rules/)).toBeTruthy()
  })

  it('assigns a free desktop to a chosen user', async () => {
    const onAction = vi.fn()
    renderWithProviders(<DesktopsTable desktops={desktops} vdiUsers={OPTIONS.vdiUsers} rdp onAction={onAction} />)
    fireEvent.click(within(screen.getByTestId('vdi-desktop-d1')).getByRole('button', { name: 'Assign' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Assign' }))
    expect(onAction).toHaveBeenCalledWith(desktops[0], 'assign', 'alice')
  })

  it('shows the user of a desktop with their realm', () => {
    const d = { ...desktops[0], id: 'd3', state: 'assigned', assignedVdiUserId: 'alice', assignedVdiUser: { email: 'alice@x.test', name: 'Alice', realmName: 'corp', realmKind: 'ldap' as const } }
    renderWithProviders(<DesktopsTable desktops={[d]} vdiUsers={OPTIONS.vdiUsers} onAction={vi.fn()} />)
    const row = within(screen.getByTestId('vdi-desktop-d3'))
    expect(row.getByText('alice@x.test (LDAP) · corp')).toBeTruthy()
  })

  it('shows an OIDC user with the type then the realm name', () => {
    const d = { ...desktops[0], id: 'd5', state: 'assigned', assignedVdiUserId: 'carol', assignedVdiUser: { email: 'carol@bench.local', name: null, realmName: 'Keycloak banc', realmKind: 'oidc' as const } }
    renderWithProviders(<DesktopsTable desktops={[d]} vdiUsers={OPTIONS.vdiUsers} onAction={vi.fn()} />)
    const row = within(screen.getByTestId('vdi-desktop-d5'))
    const cell = row.getByText('carol@bench.local (OIDC) · Keycloak banc')
    expect(cell.closest('[aria-label="carol@bench.local (OIDC) · Keycloak banc"]')).toBeTruthy()
  })

  it('shows the power and two gauges of a running desktop, a dash instead when it is stopped', () => {
    const GIB = 1024 ** 3
    const on = { ...desktops[0], id: 'd6', power: 'running', cpu: 0.25, maxcpu: 4, mem: 2 * GIB, maxmem: 8 * GIB }
    renderWithProviders(<DesktopsTable desktops={[on, { ...desktops[0], id: 'd7', power: 'stopped', cpu: 0, maxcpu: 4, mem: 0, maxmem: 8 * GIB }]} vdiUsers={OPTIONS.vdiUsers} onAction={vi.fn()} />)
    const run = within(screen.getByTestId('vdi-desktop-d6'))
    expect(run.getByText('Running')).toBeTruthy()
    expect(run.getAllByText('25%')).toHaveLength(2)
    expect(run.getByTitle('2 GiB / 8 GiB')).toBeTruthy()
    const off = within(screen.getByTestId('vdi-desktop-d7'))
    expect(off.getByText('Stopped')).toBeTruthy()
    expect(off.queryByText('0%')).toBeNull()
    expect(screen.getByTestId('vdi-desktop-d7-cpu').textContent).toBe('-')
    expect(screen.getByTestId('vdi-desktop-d7-ram').textContent).toBe('-')
  })

  it('shows a dash for a desktop whose figures are unknown', () => {
    renderWithProviders(<DesktopsTable desktops={[{ ...desktops[0], power: 'running', cpu: null, maxcpu: null, mem: null, maxmem: null }]} vdiUsers={OPTIONS.vdiUsers} onAction={vi.fn()} />)
    expect(screen.getByTestId('vdi-desktop-d1-cpu').textContent).toBe('-')
  })

  it('offers no action on a desktop being created', () => {
    renderWithProviders(<DesktopsTable desktops={[{ ...desktops[0], state: 'provisioning' }]} vdiUsers={OPTIONS.vdiUsers} onAction={vi.fn()} />)
    expect(screen.getByTestId('vdi-desktop-d1-state').textContent).toBe('Provisioning')
    expect(within(screen.getByTestId('vdi-desktop-d1')).queryAllByRole('button')).toEqual([])
  })

  it('has an icon for each state', () => {
    const states = { provisioning: 'MuiCircularProgress-indeterminate', ready: 'ri-checkbox-circle-line', assigned: 'ri-user-line', in_use: 'ri-play-circle-line', deleting: 'ri-delete-bin-line', error: 'ri-error-warning-line' }
    renderWithProviders(<DesktopsTable desktops={Object.keys(states).map(s => ({ ...desktops[0], id: `s-${s}`, state: s }))} vdiUsers={OPTIONS.vdiUsers} onAction={vi.fn()} />)
    for (const [s, icon] of Object.entries(states)) {
      expect(screen.getByTestId(`vdi-desktop-s-${s}-state`).querySelector(`.${icon}`)).toBeTruthy()
    }
  })

  it('shows the portal of the open session, a dash when there is none', () => {
    const open = { ...desktops[0], id: 'd4', state: 'in_use', portalName: 'hq' }
    renderWithProviders(<DesktopsTable desktops={[open, desktops[1]]} vdiUsers={OPTIONS.vdiUsers} onAction={vi.fn()} />)
    expect(within(screen.getByTestId('vdi-desktop-d4')).getByText('hq')).toBeTruthy()
    expect(within(screen.getByTestId('vdi-desktop-d2')).queryByText('hq')).toBeNull()
  })

  it('asks before freeing a desktop, which resets it and loses the user files', async () => {
    const onAction = vi.fn()
    const d = { ...desktops[0], id: 'd3', state: 'assigned', assignedVdiUserId: 'alice', assignedVdiUser: { email: 'alice@x.test', name: 'Alice', realmName: 'corp', realmKind: 'ldap' as const } }
    renderWithProviders(<DesktopsTable desktops={[d]} vdiUsers={OPTIONS.vdiUsers} onAction={onAction} />)
    fireEvent.click(within(screen.getByTestId('vdi-desktop-d3')).getByRole('button', { name: 'Free' }))
    expect(onAction).not.toHaveBeenCalled()
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Free vdi-sales-1')).toBeTruthy()
    expect(within(dialog).getByText(/reset/i)).toBeTruthy()
    expect(within(dialog).getByText(/files.*lost/i)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Free' }))
    expect(onAction).toHaveBeenCalledWith(d, 'unassign')
  })

  it('rebuilds a desktop in error', () => {
    const onAction = vi.fn()
    renderWithProviders(<DesktopsTable desktops={desktops} vdiUsers={OPTIONS.vdiUsers} onAction={onAction} />)
    fireEvent.click(within(screen.getByTestId('vdi-desktop-d2')).getByRole('button', { name: 'Rebuild' }))
    expect(onAction).toHaveBeenCalledWith(desktops[1], 'retry')
  })
})

describe('EntitlementsList', () => {
  const props = { name: 'sales', empty: 'Nobody', vdiUsers: OPTIONS.vdiUsers, realms: OPTIONS.realms, groupsByRealm: OPTIONS.groupsByRealm, onRemove: vi.fn() }

  it('lists users and groups with the realm of a group as name (KIND)', () => {
    renderWithProviders(<EntitlementsList {...props} onAdd={vi.fn()} entitlements={[
      { id: 'e1', vdiUserId: 'alice', vdiUserEmail: 'alice@x.test', vdiUserName: 'Alice', realmId: null, realmName: 'corp', realmKind: 'ldap', groupRef: null, createdAt: '' },
      { id: 'e2', vdiUserId: null, vdiUserEmail: null, vdiUserName: null, realmId: 'r2', realmName: 'sso', realmKind: 'oidc', groupRef: 'admins', createdAt: '' },
    ]} />)
    expect(screen.getByText('alice@x.test (LDAP)')).toBeTruthy()
    expect(screen.getByText('corp (LDAP)')).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'Realm' })).toBeTruthy()
    expect(screen.getByText('sso (OIDC)')).toBeTruthy()
    expect(screen.getByText('admins')).toBeTruthy()
  })

  it('asks the realm before the group, offers the groups of that realm only and sends both', async () => {
    const onAdd = vi.fn(async () => null)
    renderWithProviders(<EntitlementsList {...props} entitlements={[]} onAdd={onAdd} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('radio', { name: 'IdP group' }))
    const realm = within(dialog).getByRole('combobox', { name: 'Realm' }) as HTMLInputElement
    fireEvent.mouseDown(realm)
    expect((await screen.findAllByRole('option')).map(o => o.textContent)).toEqual(['corp (LDAP)', 'sso (OIDC)'])
    fireEvent.click(screen.getByRole('option', { name: 'sso (OIDC)' }))
    const who = within(dialog).getByRole('combobox', { name: 'Who' }) as HTMLInputElement
    fireEvent.mouseDown(who)
    expect((await screen.findAllByRole('option')).map(o => o.textContent)).toEqual(['admins'])
    fireEvent.change(who, { target: { value: 'ops' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(onAdd).toHaveBeenCalledWith({ realmId: 'r2', groupRef: 'ops' }))
  })
})

describe('EntitlementsList group field', () => {
  const props = { name: 'sales', empty: 'Nobody', vdiUsers: OPTIONS.vdiUsers, realms: OPTIONS.realms, groupsByRealm: OPTIONS.groupsByRealm, onRemove: vi.fn(), entitlements: [], onAdd: vi.fn() }

  it('clears the group when the realm changes', async () => {
    renderWithProviders(<EntitlementsList {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('radio', { name: 'IdP group' }))
    const who = within(dialog).getByRole('combobox', { name: 'Who' }) as HTMLInputElement
    fireEvent.change(who, { target: { value: 'ops' } })
    expect(who.value).toBe('ops')
    fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: 'Realm' }))
    fireEvent.click(await screen.findByRole('option', { name: 'sso (OIDC)' }))
    expect((within(dialog).getByRole('combobox', { name: 'Who' }) as HTMLInputElement).value).toBe('')
  })

  it('words the group help differently for an LDAP and an OIDC realm', async () => {
    renderWithProviders(<EntitlementsList {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('radio', { name: 'IdP group' }))
    const help = () => dialog.querySelector('.MuiFormHelperText-root')?.textContent ?? ''
    const ldap = help()
    expect(ldap).not.toBe('')
    fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: 'Realm' }))
    fireEvent.click(await screen.findByRole('option', { name: 'sso (OIDC)' }))
    const oidc = help()
    expect(oidc).not.toBe('')
    expect(oidc).not.toBe(ldap)
  })
})

describe('EntitlementsList VdiUser picker', () => {
  it('offers name, email and realm, and adds the chosen VdiUser', async () => {
    const onAdd = vi.fn(async () => null)
    renderWithProviders(<EntitlementsList name='sales' empty='Nobody' entitlements={[]} vdiUsers={OPTIONS.vdiUsers} realms={OPTIONS.realms} groupsByRealm={{}} onAdd={onAdd} onRemove={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    const dialog = await screen.findByRole('dialog')
    const input = within(dialog).getByRole('combobox', { name: 'Who' }) as HTMLInputElement
    expect(input.value).toBe('alice@x.test (LDAP)')
    fireEvent.mouseDown(input)
    expect((await screen.findAllByRole('option')).map(o => o.textContent)).toEqual(['alice@x.test (LDAP)'])
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(onAdd).toHaveBeenCalledWith({ vdiUserId: 'alice' }))
  })
})

describe('SessionsTable', () => {
  it('shows who was on which desktop, and how a session ended', () => {
    renderWithProviders(<SessionsTable sessions={[
      { id: 's1', desktopId: 'd1', desktopName: 'vdi-sales-1', vmid: 121, poolId: 'p1', poolName: 'sales', vdiUserId: 'alice', vdiUserEmail: 'alice@x.test', vdiUserName: 'Alice', protocol: 'spice', clientIp: '10.8.0.7', startedAt: '2026-12-01T10:00:00Z', endedAt: '2026-12-01T10:30:00Z', closeReason: 'lost' },
      { id: 's2', desktopId: 'd1', desktopName: 'vdi-sales-1', vmid: 121, poolId: 'p1', poolName: 'sales', vdiUserId: 'alice', vdiUserEmail: 'alice@x.test', vdiUserName: 'Alice', protocol: 'novnc', clientIp: null, startedAt: '2026-12-01T11:00:00Z', endedAt: null, closeReason: null },
    ]} total={2} page={1} pageSize={20} onPage={vi.fn()} onPageSize={vi.fn()} />)
    expect(screen.getAllByText('alice@x.test')).toHaveLength(2)
    expect(screen.getByText('10.8.0.7')).toBeTruthy()
    expect(screen.getByText('30 min')).toBeTruthy()
    expect(screen.getByLabelText('Lost')).toBeTruthy()
    expect(screen.getByText('Open')).toBeTruthy()
  })

  it('opens a session row with Enter or Space', () => {
    const onOpen = vi.fn()
    renderWithProviders(<SessionsTable sessions={[
      { id: 's1', desktopId: 'd1', desktopName: 'vdi-sales-1', vmid: 121, poolId: 'p1', poolName: 'sales', vdiUserId: 'alice', vdiUserEmail: 'alice@x.test', vdiUserName: 'Alice', protocol: 'spice', clientIp: null, startedAt: '2026-12-01T10:00:00Z', endedAt: null, closeReason: null },
    ]} total={1} page={1} pageSize={20} onPage={vi.fn()} onPageSize={vi.fn()} onOpen={onOpen} />)
    const row = screen.getByTestId('vdi-session-s1')
    expect(row.getAttribute('role')).toBe('button')
    expect(row.getAttribute('tabindex')).toBe('0')
    fireEvent.keyDown(row, { key: 'Enter' })
    fireEvent.keyDown(row, { key: ' ' })
    expect(onOpen).toHaveBeenCalledTimes(2)
  })

  it('shows the portal a session came through and the protocol', () => {
    renderWithProviders(<SessionsTable sessions={[
      { id: 's1', desktopId: 'd1', desktopName: 'vdi-sales-1', vmid: 121, poolId: 'p1', poolName: 'sales', vdiUserId: 'alice', vdiUserEmail: 'alice@x.test', vdiUserName: 'Alice', vdiUserRealm: 'corp', vdiUserRealmKind: 'ldap', portalId: 'pa', portalName: 'hq', protocol: 'spice', clientIp: null, startedAt: '2026-12-01T10:00:00Z', endedAt: null, closeReason: null },
    ]} total={1} page={1} pageSize={20} onPage={vi.fn()} onPageSize={vi.fn()} />)
    const row = within(screen.getByTestId('vdi-session-s1'))
    expect(row.getByText('hq')).toBeTruthy()
    expect(row.getByText('alice@x.test (LDAP) · corp')).toBeTruthy()
    expect(row.getByText('SPICE')).toBeTruthy()
  })

  it('writes a session under a minute in seconds, and the user on one line with the realm kind', () => {
    renderWithProviders(<SessionsTable sessions={[
      { id: 's3', desktopId: 'd1', desktopName: 'vdi-sales-1', vmid: 121, poolId: 'p1', poolName: 'sales', vdiUserId: 'c', vdiUserEmail: 'carol@bench.local', vdiUserName: null, vdiUserRealm: 'Keycloak banc', vdiUserRealmKind: 'oidc', protocol: 'novnc', clientIp: null, startedAt: '2026-12-01T10:00:00Z', endedAt: '2026-12-01T10:00:12Z', closeReason: 'closed' },
    ]} total={1} page={1} pageSize={20} onPage={vi.fn()} onPageSize={vi.fn()} />)
    const row = within(screen.getByTestId('vdi-session-s3'))
    expect(row.getByText('carol@bench.local (OIDC) · Keycloak banc')).toBeTruthy()
    expect(row.getByText('12 s')).toBeTruthy()
    expect(row.queryByText('0 min')).toBeNull()
  })
})

describe('SessionsTable rows', () => {
  const ROW = { id: 's1', desktopId: 'd1', desktopName: 'vdi-sales-1', vmid: 121, poolId: 'p1', poolName: 'sales', vdiUserId: 'alice', vdiUserEmail: 'alice.long.name@corp.example.test', vdiUserName: 'Alice', vdiUserRealm: 'Keycloak banc', vdiUserRealmKind: 'oidc' as const, protocol: 'spice', clientIp: null, startedAt: '2026-12-01T10:00:00Z', endedAt: null, closeReason: null }

  it('still names a protocol and an end that are no longer offered', () => {
    const old = { ...ROW, protocol: 'ssh', endedAt: '2026-12-01T10:30:00Z', closeReason: 'host_key_changed' }
    renderWithProviders(<SessionsTable sessions={[old]} total={1} page={1} pageSize={20} onPage={vi.fn()} onPageSize={vi.fn()} />)
    const row = within(screen.getByTestId('vdi-session-s1'))
    expect(row.getByText('SSH')).toBeTruthy()
    expect(row.getByLabelText('host_key_changed')).toBeTruthy()
  })

  it('opens the session of a clicked row', () => {
    const onOpen = vi.fn()
    renderWithProviders(<SessionsTable sessions={[ROW]} total={1} page={1} pageSize={20} onPage={vi.fn()} onPageSize={vi.fn()} onOpen={onOpen} />)
    fireEvent.click(screen.getByTestId('vdi-session-s1'))
    expect(onOpen).toHaveBeenCalledWith('s1')
  })

  it('never cuts the duration, and says how it ended on the same line', () => {
    const lost = { ...ROW, endedAt: '2026-12-01T12:45:00Z', closeReason: 'replaced' }
    renderWithProviders(<SessionsTable sessions={[lost]} total={1} page={1} pageSize={20} onPage={vi.fn()} onPageSize={vi.fn()} />)
    const row = within(screen.getByTestId('vdi-session-s1'))
    const duration = getComputedStyle(row.getByText('2 h 45 min'))
    expect(duration.whiteSpace).toBe('nowrap')
    expect(duration.textOverflow).not.toBe('ellipsis')
    const reason = row.getByLabelText('Replaced by another connection')
    expect(reason.parentElement).toBe(row.getByText('2 h 45 min').parentElement)
    expect(getComputedStyle(reason.parentElement!).flexWrap).not.toBe('wrap')
  })

  it('gives the user column room so the one-line user is not cut at 1500 px, like the Desktops tab', () => {
    renderWithProviders(<SessionsTable sessions={[ROW]} total={1} page={1} pageSize={20} onPage={vi.fn()} onPageSize={vi.fn()} />)
    const line = within(screen.getByTestId('vdi-session-s1')).getByText('alice.long.name@corp.example.test (OIDC) · Keycloak banc')
    expect(getComputedStyle(line).textOverflow).toBe('ellipsis')
    // The table is 1180 px wide in a window of 1500: the other columns leave the user 280 at least.
    const others = screen.getAllByRole('columnheader').filter(th => th.textContent !== 'User').map(th => getComputedStyle(th).width)
    expect(others).toHaveLength(8)
    const taken = (table: number) => others.reduce((a, w) => a + (w.endsWith('%') ? (parseFloat(w) * table) / 100 : parseFloat(w)), 0)
    expect(taken(1180)).toBeLessThanOrEqual(900)
    // In a narrow window it scrolls, and still leaves them 200.
    const table = screen.getByRole('table')
    const narrowest = parseFloat(getComputedStyle(table).minWidth)
    expect(narrowest - taken(narrowest)).toBeGreaterThanOrEqual(200)
    expect(getComputedStyle(table.parentElement!).overflowX).toBe('auto')
  })
})

describe('SessionDialog', () => {
  const DETAIL = {
    session: { id: 's1', desktopId: 'd1', desktopName: 'vdi-sales-1', vmid: 121, poolId: 'p1', poolName: 'sales', vdiUserId: 'alice', vdiUserEmail: 'alice@x.test', vdiUserName: 'Alice', vdiUserRealm: 'corp', vdiUserRealmKind: 'oidc', portalId: 'pt1', portalName: 'hq', protocol: 'spice', clientIp: '10.8.0.7', startedAt: '2026-12-01T10:00:00Z', endedAt: null, closeReason: null, lastSeenAt: '2026-12-01T10:05:00Z', durationSeconds: 300 },
    desktop: { id: 'd1', name: 'vdi-sales-1', vmid: 121, node: 'pve1', poolId: 'p1', poolName: 'sales', power: 'running' },
    user: { email: 'alice@x.test', displayName: 'Alice', realmName: 'corp', realmKind: 'oidc' },
    portal: { name: 'hq', version: 'v1.2.0' },
    client: { ip: '10.8.0.7', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', browser: 'Chrome 131 on Windows' },
    timeline: [{ at: '2026-12-01T10:00:00Z', action: 'vdi.session.start', label: 'Session opened' }],
  }

  it('shows the layout of an open session with the Disconnect button and a timeline', () => {
    swr.answer = { data: DETAIL }
    renderWithProviders(<SessionDialog sessionId='s1' onClose={vi.fn()} onViewDesktop={vi.fn()} />)
    expect(swr.urls).toContain('/api/v1/vdi/sessions/s1')
    const d = within(screen.getByTestId('vdi-session-dialog'))
    expect(d.getByText('vdi-sales-1')).toBeTruthy()
    expect(d.getByText('In progress')).toBeTruthy()
    // The name on the same line as the address.
    expect(d.getByText(/^alice@x\.test/).textContent).toBe('alice@x.test (OIDC) · corp · Alice')
    expect(d.getByText('vdi-sales-1 · #121 · pve1 · sales')).toBeTruthy()
    expect(d.getByText('SPICE · hq v1.2.0 · 10.8.0.7')).toBeTruthy()
    expect(d.getByText('Chrome 131 on Windows')).toBeTruthy()
    expect(d.getByText('Session opened')).toBeTruthy()
    expect(d.getByRole('button', { name: 'Disconnect' })).toBeTruthy()
  })

  it('still shows a session of a protocol and an end that are no longer offered', () => {
    swr.answer = { data: { ...DETAIL, session: { ...DETAIL.session, protocol: 'ssh', endedAt: '2026-12-01T10:30:00Z', closeReason: 'host_key_changed' } } }
    renderWithProviders(<SessionDialog sessionId='s1' onClose={vi.fn()} onViewDesktop={vi.fn()} />)
    const d = within(screen.getByTestId('vdi-session-dialog'))
    expect(d.getByText('SSH · hq v1.2.0 · 10.8.0.7')).toBeTruthy()
    expect(d.getByText('host_key_changed')).toBeTruthy()
  })

  it('has no Disconnect for a closed session, and says why it ended', () => {
    swr.answer = { data: { ...DETAIL, session: { ...DETAIL.session, endedAt: '2026-12-01T10:00:12Z', closeReason: 'replaced', durationSeconds: 12 } } }
    renderWithProviders(<SessionDialog sessionId='s1' onClose={vi.fn()} onViewDesktop={vi.fn()} />)
    const d = within(screen.getByTestId('vdi-session-dialog'))
    expect(d.queryByRole('button', { name: 'Disconnect' })).toBeNull()
    expect(d.getByText('12 s')).toBeTruthy()
    expect(d.getByText('Replaced by another connection')).toBeTruthy()
  })

  it('asks for confirmation before it sends the disconnect', async () => {
    swr.answer = { data: DETAIL }
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ data: { ok: true } }), { status: 200 }))
    vi.stubGlobal('fetch', fetchSpy)
    try {
      const onChanged = vi.fn()
      renderWithProviders(<SessionDialog sessionId='s1' onClose={vi.fn()} onViewDesktop={vi.fn()} onChanged={onChanged} />)
      fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
      expect(fetchSpy).not.toHaveBeenCalled()
      fireEvent.click(within(await screen.findByRole('dialog', { name: /Disconnect/ })).getByRole('button', { name: 'Disconnect' }))
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith('/api/v1/vdi/sessions/s1/disconnect', expect.objectContaining({ method: 'POST' })))
      await waitFor(() => expect(onChanged).toHaveBeenCalled())
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('shows the portal name alone and the status as a chip', () => {
    swr.answer = { data: { ...DETAIL, portal: { name: 'Portail banc', version: null } } }
    renderWithProviders(<SessionDialog sessionId='s1' onClose={vi.fn()} onViewDesktop={vi.fn()} />)
    const d = within(screen.getByTestId('vdi-session-dialog'))
    expect(d.getByText('SPICE · Portail banc · 10.8.0.7')).toBeTruthy()
    expect(d.getByText('In progress').closest('.MuiChip-root')).not.toBeNull()
  })

  it('refreshes the detail when the disconnect answers 404 (closed meanwhile)', async () => {
    swr.answer = { data: DETAIL }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })))
    const onChanged = vi.fn()
    try {
      renderWithProviders(<SessionDialog sessionId='s1' onClose={vi.fn()} onViewDesktop={vi.fn()} onChanged={onChanged} />)
      fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
      fireEvent.click(within(await screen.findByRole('dialog', { name: /Disconnect/ })).getByRole('button', { name: 'Disconnect' }))
      await waitFor(() => expect(swr.mutate).toHaveBeenCalled())
      await waitFor(() => expect(onChanged).toHaveBeenCalled())
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('closes with a Close button, not a Cancel one', () => {
    swr.answer = { data: DETAIL }
    renderWithProviders(<SessionDialog sessionId='s1' onClose={vi.fn()} onViewDesktop={vi.fn()} />)
    expect(within(screen.getByTestId('vdi-session-dialog')).getAllByRole('button', { name: 'Close' }).length).toBe(2)
  })

  it('drops the not-found alert once the refreshed detail shows the session ended', async () => {
    swr.answer = { data: DETAIL }
    swr.mutate.mockImplementation(async () => { swr.answer = { data: { ...DETAIL, session: { ...DETAIL.session, endedAt: '2026-12-01T10:00:12Z', closeReason: 'closed' } } } })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })))
    try {
      renderWithProviders(<SessionDialog sessionId='s1' onClose={vi.fn()} onViewDesktop={vi.fn()} />)
      fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
      fireEvent.click(within(await screen.findByRole('dialog', { name: /Disconnect/ })).getByRole('button', { name: 'Disconnect' }))
      await waitFor(() => expect(swr.mutate).toHaveBeenCalled())
      await waitFor(() => expect(screen.getAllByText('Ended').length).toBeGreaterThan(0))
      expect(within(screen.getByTestId('vdi-session-dialog')).queryByRole('alert')).toBeNull()
    } finally {
      swr.mutate.mockReset()
      vi.unstubAllGlobals()
    }
  })

  it('goes to the desktop of the session', () => {
    swr.answer = { data: DETAIL }
    const onViewDesktop = vi.fn()
    renderWithProviders(<SessionDialog sessionId='s1' onClose={vi.fn()} onViewDesktop={onViewDesktop} />)
    fireEvent.click(screen.getByRole('button', { name: 'View desktop' }))
    expect(onViewDesktop).toHaveBeenCalledWith('p1')
  })
})

const BY0 = { provisioning: 0, ready: 0, assigned: 0, in_use: 0, deleting: 0, error: 0 }
const HOURS = Array.from({ length: 24 }, (_, i) => ({ hour: new Date(Date.UTC(2026, 11, 5, 11 + i)).toISOString(), concurrent: i % 5 }))
const OVERVIEW: VdiOverviewData = {
  desktops: { provisioning: 0, ready: 3, assigned: 2, in_use: 1, deleting: 0, error: 0 },
  sessions24h: HOURS, peakSessions24h: 4,  nodes: [{ connectionId: 'c1', node: 'pve1', cpuUsed: 2, cpuTotal: 8, memUsed: 2147483648, memTotal: 8589934592, desktops: 4, running: 2, nodeCpuTotal: 16, nodeMemTotal: 34359738368 }],
  openSessions: 4, vdiUsers: 12, portals: { total: 2, online: 1 },
  resources: { cpuUsed: 1.5, cpuTotal: 8, memUsed: 2147483648, memTotal: 8589934592, running: 2 },
  pools: [{ id: 'p1', name: 'sales', templateName: 'tpl-win', connectionName: 'PVE-LAB', byState: { ...BY0, ready: 3, assigned: 2, in_use: 1 }, enabled: true, maxSize: 10, ready: 3, held: 3, total: 6, lastError: null }],
  alerts: [],
  recentSessions: [
    { id: 's1', desktopId: 'd1', desktopName: 'vdi-sales-1', vmid: 1, poolId: 'p1', poolName: 'sales', vdiUserId: 'a', vdiUserEmail: 'alice@x.test', vdiUserName: 'Alice', vdiUserRealm: 'corp', vdiUserRealmKind: 'ldap', protocol: 'novnc', clientIp: null, startedAt: '2026-12-01T09:00:00Z', endedAt: null, closeReason: null, durationSeconds: 5400 },
    { id: 's2', desktopId: 'd2', desktopName: 'vdi-sales-2', vmid: 2, poolId: 'p1', poolName: 'sales', vdiUserId: 'c', vdiUserEmail: 'carol@bench.local', vdiUserName: null, vdiUserRealm: 'Keycloak banc', vdiUserRealmKind: 'oidc', portalName: 'hq', protocol: 'spice', clientIp: null, startedAt: '2026-12-01T08:00:00Z', endedAt: '2026-12-01T08:00:12Z', closeReason: 'closed', durationSeconds: 12 },
  ],
}

describe('VdiOverview', () => {
  it('shows the tiles with their values and details', () => {
    renderWithProviders(<VdiOverview overview={{ ...OVERVIEW, connected: 3, licence: { provider: false, over: true } }} />)
    const desktops = screen.getByTestId('vdi-tile-desktops').textContent!
    expect(desktops).toContain('6')
    expect(desktops).toContain('3 free')
    expect(screen.getByTestId('vdi-tile-sessions').textContent).toContain('4')
    expect(screen.getByTestId('vdi-tile-sessions').textContent).toContain('peak 4 in 24 h')
    expect(screen.getByTestId('vdi-tile-users').textContent).toContain('Users connected3out of 12 known users')
    expect(screen.getByTestId('vdi-tile-alerts').textContent).toContain('0')
    expect(screen.getByText('No alert')).toBeTruthy()
  })

  it('shows the provider the users connected out of those licensed, and that the licence is exceeded', () => {
    const licence = { provider: true, licensed: 50, now: 54, level: 'over', overDays: 1, until: null, term: 'running', growthRefused: null, highest: { peak: 56, at: '2026-12-30T10:00:00Z' } } as const
    renderWithProviders(<VdiOverview overview={{ ...OVERVIEW, connected: 3, licence, alerts: [{ kind: 'licence_over', name: '' }] }} />)
    expect(screen.getByTestId('vdi-tile-users').textContent).toContain('54 / 50highest level: 56')
    expect(screen.getByTestId('vdi-alert-licence_over').textContent).toBe('VDI license exceeded')
  })

  it('navigates from the tiles and from a pool row', () => {
    const onNavigate = vi.fn()
    renderWithProviders(<VdiOverview overview={OVERVIEW} onNavigate={onNavigate} />)
    fireEvent.click(screen.getByTestId('vdi-tile-desktops'))
    expect(onNavigate).toHaveBeenLastCalledWith('desktops')
    fireEvent.click(screen.getByTestId('vdi-tile-sessions'))
    expect(onNavigate).toHaveBeenLastCalledWith('sessions')
    fireEvent.click(screen.getByTestId('vdi-tile-users'))
    expect(onNavigate).toHaveBeenLastCalledWith('sessions')
    fireEvent.click(screen.getByTestId('vdi-overview-pool-p1'))
    expect(onNavigate).toHaveBeenLastCalledWith('desktops', 'p1')
  })

  it('shows the pool with its template, cluster and state chips', () => {
    renderWithProviders(<VdiOverview overview={OVERVIEW} />)
    const row = within(screen.getByTestId('vdi-overview-pool-p1'))
    expect(row.getByText('sales')).toBeTruthy()
    expect(row.getByText(/tpl-win/)).toBeTruthy()
    expect(row.getByText(/PVE-LAB/)).toBeTruthy()
    expect(row.getByText('3 free')).toBeTruthy()
  })

  it('renders the ring, the curve and the node bars', () => {
    renderWithProviders(<VdiOverview overview={OVERVIEW} />)
    expect(screen.getByTestId('vdi-chart-ring')).toBeTruthy()
    expect(screen.getByTestId('vdi-chart-curve')).toBeTruthy()
    expect(screen.getByTestId('vdi-chart-nodes')).toBeTruthy()
  })

  it('shows one row per node with what the VDI desktops use and its share of the node', () => {
    const nodes = [
      ...OVERVIEW.nodes,
      { connectionId: 'c1', node: 'pve2', cpuUsed: 1, cpuTotal: 4, memUsed: 1073741824, memTotal: 4294967296, desktops: 1, running: 1, nodeCpuTotal: null, nodeMemTotal: null },
    ]
    renderWithProviders(<VdiOverview overview={{ ...OVERVIEW, nodes }} />)
    const one = within(screen.getByTestId('vdi-node-row-pve1'))
    expect(one.getByText('2 desktops running of 4')).toBeTruthy()
    expect(one.getByText('CPU 2 vCPU · 12.5% of the node')).toBeTruthy()
    expect(one.getByText('RAM 2 GiB · 6.3% of the node')).toBeTruthy()
    const two = within(screen.getByTestId('vdi-node-row-pve2'))
    expect(two.getByText('1 desktop running of 1')).toBeTruthy()
    expect(two.getByText('CPU 1 vCPU')).toBeTruthy()
    expect(screen.getByText('VDI load on the nodes')).toBeTruthy()
  })

  it('lists the latest sessions with a status, the user and the exact duration', () => {
    renderWithProviders(<VdiOverview overview={OVERVIEW} />)
    const open = within(screen.getByTestId('vdi-overview-session-s1'))
    expect(open.getByText('In progress')).toBeTruthy()
    expect(open.getByText('alice@x.test (LDAP) · corp')).toBeTruthy()
    expect(open.getByText('1 h 30 min')).toBeTruthy()
    const done = within(screen.getByTestId('vdi-overview-session-s2'))
    expect(done.getByText('Ended')).toBeTruthy()
    expect(done.getByText('12 s')).toBeTruthy()
    expect(done.getByText('hq')).toBeTruthy()
    expect(done.getByText('carol@bench.local (OIDC) · Keycloak banc')).toBeTruthy()
  })

  it('opens a latest session with the keyboard', () => {
    const onOpenSession = vi.fn()
    renderWithProviders(<VdiOverview overview={OVERVIEW} onOpenSession={onOpenSession} />)
    const row = screen.getByTestId('vdi-overview-session-s1')
    expect(row.getAttribute('role')).toBe('button')
    expect(row.getAttribute('tabindex')).toBe('0')
    fireEvent.keyDown(row, { key: 'Enter' })
    fireEvent.keyDown(row, { key: ' ' })
    expect(onOpenSession).toHaveBeenCalledTimes(2)
    expect(onOpenSession).toHaveBeenCalledWith('s1')
  })

  it('opens a latest session in the details panel', () => {
    const onOpenSession = vi.fn()
    renderWithProviders(<VdiOverview overview={OVERVIEW} onOpenSession={onOpenSession} />)
    fireEvent.click(screen.getByTestId('vdi-overview-session-s2'))
    expect(onOpenSession).toHaveBeenCalledWith('s2')
  })

  it('hides the node load card from a tenant that is not the provider', () => {
    renderWithProviders(<VdiOverview overview={{ ...OVERVIEW, portals: null }} />)
    expect(screen.queryByText('VDI load on the nodes')).toBeNull()
    expect(screen.queryByTestId('vdi-chart-nodes')).toBeNull()
  })

  it('says so when the resources are unknown, and lists the alerts', () => {
    renderWithProviders(<VdiOverview overview={{ ...OVERVIEW, resources: null, nodes: [], alerts: [{ kind: 'pool_full', poolId: 'p1', name: 'sales' }] }} />)
    expect(screen.getByText('Resources unavailable')).toBeTruthy()
    expect(screen.queryByText('No alert')).toBeNull()
    expect(screen.getByTestId('vdi-tile-alerts').textContent).toContain('1')
    expect(screen.getByText(/sales/, { selector: '[data-testid="vdi-alert-pool_full"] *' })).toBeTruthy()
  })
})

describe('LoadChart', () => {
  const answer = (points: unknown[]) => ({ data: { timeframe: 'day', desktops: 3, missing: 0, points } })

  it('asks the day by default and the chosen timeframe when the selector changes', () => {
    swr.answer = answer([])
    renderWithProviders(<VdiOverview overview={OVERVIEW} />)
    expect(swr.urls).toContain('/api/v1/vdi/overview/load?timeframe=day')
    fireEvent.click(screen.getByTestId('vdi-load-tf-week'))
    expect(swr.urls.at(-1)).toBe('/api/v1/vdi/overview/load?timeframe=week')
    fireEvent.click(screen.getByTestId('vdi-load-tf-hour'))
    expect(swr.urls.at(-1)).toBe('/api/v1/vdi/overview/load?timeframe=hour')
  })

  it('says there is no data when the series is empty', () => {
    swr.answer = answer([])
    renderWithProviders(<VdiOverview overview={OVERVIEW} />)
    expect(within(screen.getByTestId('vdi-load')).getByText('No data')).toBeTruthy()
    expect(screen.queryByTestId('vdi-load-chart')).toBeNull()
  })

  it('shows a spinner, not dots, while the series loads', () => {
    swr.answer = undefined
    renderWithProviders(<VdiOverview overview={OVERVIEW} />)
    const card = within(screen.getByTestId('vdi-load'))
    expect(card.getByTestId('vdi-load-loading')).toBeTruthy()
    expect(card.queryByText('...')).toBeNull()
  })

  it('draws the two curves with their legend when there are points', () => {
    swr.answer = answer([{ time: 1000, vcpu: 2, memBytes: 3 * 1024 ** 3 }, { time: 1060, vcpu: 3, memBytes: 4 * 1024 ** 3 }])
    renderWithProviders(<VdiOverview overview={OVERVIEW} />)
    const card = within(screen.getByTestId('vdi-load'))
    expect(card.getByText('vCPU used')).toBeTruthy()
    expect(card.getByText('RAM used')).toBeTruthy()
    expect(card.queryByText('No data')).toBeNull()
    expect(screen.getByTestId('vdi-load-chart')).toBeTruthy()
  })

  it('fills the areas with a gradient that fades to transparent and has its own id', () => {
    swr.answer = answer([{ time: 1000, vcpu: 2, memBytes: 3 * 1024 ** 3 }, { time: 1060, vcpu: 3, memBytes: 4 * 1024 ** 3 }])
    // jsdom has no layout: give the chart box a size so that Recharts draws.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 600, height: 220, top: 0, left: 0, right: 600, bottom: 220, x: 0, y: 0, toJSON: () => ({}) })
    const { container } = renderWithProviders(<VdiOverview overview={OVERVIEW} />)
    const ids = [...container.querySelectorAll('[data-testid="vdi-load-chart"] linearGradient')].map(g => g.id)
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
    expect(ids.every(id => /^vdi-load-(cpu|ram)-[^:]+$/.test(id))).toBe(true)
    expect(container.querySelector('[data-testid="vdi-load-chart"] linearGradient stop[stop-opacity="0"]')).not.toBeNull()
    for (const id of ids) expect(container.querySelector(`[data-testid="vdi-load-chart"] path[fill="url(#${id})"]`)).not.toBeNull()
  })
})

// ---- RDP desktops (roadmap#285) ----

const WIN_OPTIONS = {
  ...OPTIONS,
  templates: [
    { ...OPTIONS.templates[0], os: { type: 'windows' as const, name: 'Windows 11' } },
    { ...OPTIONS.templates[0], vmid: 28700, name: 'deb-tpl', os: { type: 'linux' as const, name: 'Debian' } },
  ],
  allowedNetworks: [] as string[],
}
/** A Linux template alone. */
const LINUX_OPTIONS = { ...WIN_OPTIONS, templates: [WIN_OPTIONS.templates[1]] }
const LINUX_TEMPLATE_HELP = 'The template must contain GNOME, gnome-remote-desktop, python3 and the QEMU agent. For a taskbar that stays visible, add the Dash to Dock extension.'
const PREPARE_HELP = 'A new desktop takes several minutes to prepare: keep enough of them spare for the morning peak, or create all desktops up front.'
const saveButton = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement

describe('PoolDialog RDP', () => {
  const open = (props: Partial<React.ComponentProps<typeof PoolDialog>> = {}) => {
    const onSubmit = vi.fn(async (_body: unknown): Promise<string | null> => null)
    renderWithProviders(<PoolDialog open options={WIN_OPTIONS} onClose={vi.fn()} onSubmit={onSubmit} {...props} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    return onSubmit
  }

  it('requires networks and says what a desktop needs', async () => {
    const onSubmit = open()
    expect(screen.getByText(NETWORKS_HELP)).toBeTruthy()
    expect(screen.getByText('The Windows account is created automatically. It belongs to that desktop only, with no access to company shares.')).toBeTruthy()
    expect(screen.getByText('Windows in VDI requires Microsoft access licences. ProxCenter does not check them.')).toBeTruthy()
    expect(screen.getByText(PREPARE_HELP)).toBeTruthy()
    expect(saveButton().disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Desktop networks'), { target: { value: '10.1.0.0/24' } })
    fireEvent.click(saveButton())
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ desktopNetworks: ['10.1.0.0/24'] })
  })

  it.each([
    ['of another system', { type: 'other' as const, name: null }],
    ['whose system is not known', undefined],
  ])('refuses a template %s, with the reason on its field', (_why, os) => {
    open({ options: { ...WIN_OPTIONS, allowedNetworks: ['10.1.0.0/24'], templates: [{ ...WIN_OPTIONS.templates[0], os }] } })
    expect(screen.getByRole('combobox', { name: 'Template', description: NEEDS_SYSTEM })).toBeTruthy()
    expect(saveButton().disabled).toBe(true)
  })

  it('takes a Linux template and says what it must contain, with no licence to mention', async () => {
    const onSubmit = open({ options: { ...LINUX_OPTIONS, domains: [{ id: 'dom1', name: 'Head office' }] } })
    expect(screen.queryByText(NEEDS_SYSTEM)).toBeNull()
    expect(screen.getByText(LINUX_TEMPLATE_HELP)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Prepare a template' }).getAttribute('href')).toBe('/automation/templates?tab=vdi')
    expect(screen.getByText('An account is created automatically for each user. It belongs to that desktop only.')).toBeTruthy()
    expect(screen.getByText(PREPARE_HELP)).toBeTruthy()
    expect(screen.queryByRole('radiogroup')).toBeNull()
    expect(screen.queryByRole('radio')).toBeNull()
    expect(screen.getByRole('dialog').textContent).not.toMatch(/licen[cs]e|Windows|Microsoft|domain account|Of the domain/i)
    fireEvent.change(screen.getByLabelText('Desktop networks'), { target: { value: '10.1.0.0/24' } })
    fireEvent.click(saveButton())
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ templateVmid: 28700, desktopNetworks: ['10.1.0.0/24'] })
    expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('domainId')
  })

  it('keeps what is for Linux out of a Windows pool', () => {
    open()
    expect(screen.queryByText(LINUX_TEMPLATE_HELP)).toBeNull()
    expect(screen.queryByText(/An account is created automatically for each user/)).toBeNull()
  })

  it('sends no domain once the template is changed to a Linux one, and has it again on the way back', async () => {
    const onSubmit = open({ options: { ...WIN_OPTIONS, allowedNetworks: ['10.1.0.0/24'], domains: [{ id: 'dom1', name: 'Head office' }] } })
    const take = (name: RegExp) => {
      fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Template' }))
      fireEvent.click(screen.getByRole('option', { name }))
    }
    fireEvent.click(screen.getByRole('radio', { name: 'Of the domain' }))
    take(/deb-tpl/)
    expect(screen.queryByRole('combobox', { name: 'Domain' })).toBeNull()
    take(/win11-tpl/)
    expect(screen.getByRole('combobox', { name: 'Domain' }).textContent).toBe('Head office')
    take(/deb-tpl/)
    fireEvent.click(saveButton())
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ templateVmid: 28700 })
    expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('domainId')
  })

  it('sends the domain chosen for Windows again, after a detour by a Linux template', async () => {
    const onSubmit = open({ options: { ...WIN_OPTIONS, allowedNetworks: ['10.1.0.0/24'], domains: [{ id: 'dom1', name: 'Head office' }] } })
    fireEvent.click(screen.getByRole('radio', { name: 'Of the domain' }))
    for (const name of [/deb-tpl/, /win11-tpl/]) {
      fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Template' }))
      fireEvent.click(screen.getByRole('option', { name }))
    }
    fireEvent.click(saveButton())
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ templateVmid: 28600, domainId: 'dom1' })
  })

  it('shows a Linux pool without a licence or an account to choose when it is edited', () => {
    open({ pool: { ...POOL, protocols: ['rdp'], templateVmid: 28700, desktopNetworks: ['10.1.0.0/24'] } })
    expect(screen.getByText(LINUX_TEMPLATE_HELP)).toBeTruthy()
    expect(screen.queryByRole('radiogroup')).toBeNull()
    expect(screen.queryByText(/licences/)).toBeNull()
  })

  it.each([
    ['pool_changed', /changed meanwhile/],
    ['tenant_networks_missing', /provider has not allowed any network/],
    ['networks_required', /RDP needs at least one desktop network/],
    ['network_not_allowed', /outside the networks the provider allows/],
    ['rdp_template_os', /RDP needs a Windows or Linux template/],
    ['rdp_name_pattern', /15 characters/],
    ['rdp_domain_windows_template', /A domain needs a Windows template/],
  ])('says %s in words and keeps what was typed', async (code, text) => {
    const onSubmit = vi.fn(async () => code as string)
    renderWithProviders(<PoolDialog open options={{ ...WIN_OPTIONS, allowedNetworks: ['10.1.0.0/24'] }} onClose={vi.fn()} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    fireEvent.click(saveButton())
    expect((await screen.findByRole('alert')).textContent).toMatch(text)
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('sales')
  })
})

describe('PoolsTable held back', () => {
  const show = (lastError: string) => renderWithProviders(<PoolsTable pools={[{ ...POOL, protocols: ['rdp'], lastError }]} options={OPTIONS} onEdit={vi.fn()} onDelete={vi.fn()} onForget={vi.fn()} />)

  it('says why a pool is held back and what to do, cause first', () => {
    show('rdp_no_address')
    const alert = screen.getByTestId('vdi-pool-held-p1')
    expect(alert.textContent).toContain('sales')
    expect(alert.textContent).toContain('DHCP')
    expect(alert.textContent).toContain('Once the cause is fixed, delete the desktops in error.')
    expect(alert.textContent).not.toContain('waiting to start')
    // One instruction at a time: rebuilding is the hint of the desktop, not of the pool.
    expect(alert.textContent).not.toMatch(/rebuild/i)
  })

  it('says for the desktop names that no desktop can be created any more', () => {
    show('rdp_name_pattern')
    const text = screen.getByTestId('vdi-pool-held-p1').textContent
    expect(text).toContain('No desktop can be created any more.')
    expect(text).not.toContain('starts')
  })

  it('says for a template whose system does not suit the pool to use another one in a new pool', () => {
    show('rdp_not_windows')
    expect(screen.getByTestId('vdi-pool-held-p1').textContent).toContain('Use a Windows template in a new pool, or a Linux one if that pool has no domain.')
  })

  it.each(['rdp_not_generalized', 'rdp_not_windows', 'rdp_linux_incomplete', 'rdp_apps_needs_server'])('says for %s that the pool keeps its bad template, and to delete it once unused', (code) => {
    show(code)
    const text = screen.getByTestId('vdi-pool-held-p1').textContent!
    expect(text).toContain('This pool keeps its template: its new desktops would fail too. Delete it once nobody uses its desktops.')
    expect(text).not.toContain('Once the cause is fixed')
    expect(text).not.toContain('waiting to start')
    expect(text.match(/keeps its template/g)).toHaveLength(1)
  })

  it('adds nothing under the table for another error', () => {
    show('template_missing')
    expect(screen.queryByTestId('vdi-pool-held-p1')).toBeNull()
  })
})

describe('DesktopsTable RDP', () => {
  const base = { id: 'd1', poolId: 'p1', vmid: 121, node: 'pve1', name: 'vdi-sales-1', state: 'ready', power: 'stopped', assignedVdiUserId: null, assignedVdiUser: null, lastSessionEndAt: null, error: null as string | null, createdAt: '', prepStep: null as string | null, rdpReady: true }
  const show = (over: Partial<typeof base> & Record<string, unknown>, rdp = true) => {
    const onAction = vi.fn()
    renderWithProviders(<DesktopsTable desktops={[{ ...base, ...over }]} vdiUsers={OPTIONS.vdiUsers} rdp={rdp} onAction={onAction} />)
    return onAction
  }
  const row = () => within(screen.getByTestId('vdi-desktop-d1'))
  const state = () => screen.getByTestId('vdi-desktop-d1-state').textContent

  it.each([
    ['boot', 'Waiting to start'],
    ['configure', 'Setting up the system'],
    ['join', 'Joining the domain'],
    ['verify', 'Checking'],
    ['stop', 'Shutting down'],
    ['role', 'Installing the role'],
  ])('says the preparation step %s in words', (prepStep, text) => {
    show({ state: 'provisioning', prepStep, rdpReady: false })
    expect(state()).toContain(text)
  })

  it('offers Delete and Rebuild on a desktop waiting for its boot', async () => {
    const onAction = show({ state: 'provisioning', prepStep: 'boot', rdpReady: false })
    fireEvent.click(row().getByRole('button', { name: 'Rebuild' }))
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ id: 'd1' }), 'retry')
    fireEvent.click(row().getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ id: 'd1' }), 'delete')
  })

  it.each(['configure', 'verify', 'stop', null])('offers nothing on a desktop in provisioning at step %s', (prepStep) => {
    show({ state: 'provisioning', prepStep, rdpReady: false })
    expect(row().queryAllByRole('button')).toEqual([])
  })

  it.each([
    'rdp_boot_failed', 'rdp_setup_timeout', 'rdp_not_windows', 'rdp_configure_failed', 'rdp_no_address', 'rdp_not_generalized', 'rdp_verify_failed', 'rdp_stop_timeout',
    'rdp_domain_not_found', 'rdp_domain_join_failed', 'rdp_ad_name_taken', 'rdp_ad_refused', 'rdp_ad_unreachable', 'rdp_linux_incomplete',
    'rdp_apps_needs_server', 'rdp_role_failed', 'rdp_role_timeout',
  ])('says the error %s in words, with what to do', (code) => {
    show({ state: 'error', error: code, rdpReady: false })
    expect(state()).not.toContain('rdp_')
    const todo = screen.getByTestId(`vdi-remedy-${code}`)
    expect(todo.textContent).not.toContain('rdp_')
    expect(todo.textContent!.length).toBeGreaterThan(40)
  })

  it.each<[string, Record<string, unknown>]>([
    ['assigned', {}],
    ['in_use', {}],
    ['ready', { lastSessionEndAt: '2026-12-01T10:00:00Z' }],
    ['ready', { name: 'vdi-marketing-12' }],
  ])('says a desktop that can no longer be prepared is to be recreated (%s %o)', (s, over) => {
    show({ state: s, rdpReady: false, ...over })
    expect(state()).toContain('To recreate for RDP')
  })

  it.each([
    ['a free desktop never used, which is still to be prepared', { state: 'ready', rdpReady: false }, true],
    ['a prepared desktop', { state: 'assigned', rdpReady: true }, true],
    ['a pool without RDP', { state: 'assigned', rdpReady: false }, false],
  ])('does not say it for %s', (_why, over, rdp) => {
    show(over, rdp)
    expect(state()).not.toContain('To recreate for RDP')
  })

  it.each([
    ['a prepared desktop', {}, true, true],
    ['a desktop not prepared yet', { rdpReady: false }, true, false],
    ['a prepared desktop of a pool without RDP', {}, false, false],
    ['a desktop of a pool made before RDP', { rdpReady: false }, false, false],
  ])('offers to assign only what the server takes: %s', (_what, over, rdp, offered) => {
    show(over, rdp)
    expect(!!row().queryByRole('button', { name: 'Assign' })).toBe(offered)
    // The rest of what a free desktop allows stays.
    expect(row().getByRole('button', { name: 'Delete' })).toBeTruthy()
  })

  it('offers to accept a new certificate on a prepared desktop only', () => {
    show({ rdpReady: false, state: 'assigned' })
    expect(row().queryByRole('button', { name: 'More actions' })).toBeNull()
    cleanup()
    show({ rdpReady: true })
    fireEvent.click(row().getByRole('button', { name: 'More actions' }))
    expect(screen.getByRole('menuitem', { name: 'Accept the new certificate' })).toBeTruthy()
  })

  describe('the certificate dialog', () => {
    const fp = (c: string) => `sha256:${c.repeat(64)}`
    const answers = (...list: Array<{ status?: number; body: unknown }>) => {
      const spy = vi.fn(async () => { const a = list.shift()!; return new Response(JSON.stringify(a.body), { status: a.status ?? 200 }) })
      vi.stubGlobal('fetch', spy)
      return spy
    }
    const openDialog = async () => {
      fireEvent.click(row().getByRole('button', { name: 'More actions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Accept the new certificate' }))
      return within(await screen.findByRole('dialog'))
    }
    const url = '/api/v1/vdi/pools/p1/desktops/d1/certificate'
    afterEach(() => vi.unstubAllGlobals())

    it('waits, shows both fingerprints and the warning, then accepts the one it showed', async () => {
      const spy = answers({ body: { data: { current: fp('a'), seen: fp('b') } } }, { body: { data: { current: fp('b'), seen: fp('b') } } })
      let release = () => {}
      const gate = new Promise<void>(resolve => { release = resolve })
      vi.stubGlobal('fetch', vi.fn(async (...args: Parameters<typeof spy>) => { await gate; return spy(...args) }))
      show({})
      const d = await openDialog()
      expect(d.getByRole('progressbar')).toBeTruthy()
      release()
      expect(await d.findByText(fp('a'))).toBeTruthy()
      expect(d.getByText(fp('b'))).toBeTruthy()
      expect(d.getByText('This fingerprint comes from the desktop itself: ProxCenter cannot check it any other way.')).toBeTruthy()
      expect(d.getByText('Accept only if you know why the certificate changed (renewed by an administrator, for instance). Otherwise, recreate the desktop.')).toBeTruthy()
      expect(screen.getByRole('dialog').textContent).not.toMatch(/already used|see on the desktop/i)
      expect(screen.getByRole('dialog').textContent).not.toMatch(/verified/i)
      fireEvent.click(d.getByRole('button', { name: 'Accept' }))
      await waitFor(() => expect(spy).toHaveBeenCalledTimes(2))
      expect(spy.mock.calls[0]).toEqual([url, expect.objectContaining({ method: 'POST', body: JSON.stringify({ action: 'read' }) })])
      expect(spy.mock.calls[1]).toEqual([url, expect.objectContaining({ method: 'POST', body: JSON.stringify({ action: 'accept', seen: fp('b') }) })])
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('has nothing to accept when the desktop still shows the stored one', async () => {
      answers({ body: { data: { current: fp('a'), seen: fp('a') } } })
      show({})
      const d = await openDialog()
      expect(await d.findByText('The desktop still shows the stored certificate: there is nothing to accept.')).toBeTruthy()
      expect(d.queryByRole('button', { name: 'Accept' })).toBeNull()
    })

    it.each([
      ['desktop_not_prepared', /not been prepared for RDP/],
      ['vm_missing', /VM is gone/],
      ['desktop_off', /desktop is off/],
      ['agent_unavailable', /guest agent does not answer/],
    ])('says %s in words', async (code, text) => {
      answers({ status: 409, body: { error: code } })
      show({})
      const d = await openDialog()
      expect((await d.findByRole('alert')).textContent).toMatch(text)
      expect(d.queryByRole('button', { name: 'Accept' })).toBeNull()
    })

    it('reads again after certificate_changed', async () => {
      answers(
        { body: { data: { current: fp('a'), seen: fp('b') } } },
        { status: 409, body: { error: 'certificate_changed' } },
        { body: { data: { current: fp('a'), seen: fp('c') } } },
      )
      show({})
      const d = await openDialog()
      fireEvent.click(await d.findByRole('button', { name: 'Accept' }))
      expect(await d.findByText(/certificate changed/i)).toBeTruthy()
      fireEvent.click(d.getByRole('button', { name: 'Read again' }))
      expect(await d.findByText(fp('c'))).toBeTruthy()
    })
  })
})

const BUILD = {
  version: 1, finishedAt: null, id: 'b1', connectionId: 'c1', vdcId: null, sourceVmid: 125, sourceNode: 'pve1', vmid: 900, node: 'pve1', name: 'win11-rdp', note: null as string | null, system: null as string | null, step: 'sysprep', stepAt: '2026-12-25T10:00:00Z', error: null as string | null, errorDetail: null as string | null, createdAt: '2026-12-25T09:55:00Z' }

/** What only a Linux copy ends with. */
const LINUX_BUILD_ERRORS = [
  'build_not_linux', 'build_linux_incomplete', 'build_linux_unsupported', 'build_used_desktop', 'build_disk_encrypted', 'build_fixed_network',
  'build_seal_failed', 'build_seal_timeout', 'build_host_access',
]
const LOCALES: Array<[string, any]> = Object.entries({ en, fr, de, es, ko, 'zh-CN': zhCN })

describe('BuildFailure', () => {
  const show = (over: Partial<typeof BUILD>) => {
    renderWithProviders(<BuildFailure build={{ ...BUILD, ...over }} />)
  }

  it('shows why a build failed, what to do, and what Windows said as text in a scrollable block', () => {
    show({ step: 'error', error: 'build_sysprep_failed', errorDetail: '<b>SYSPRP</b> Package was installed for a user' })
    expect(screen.getByTestId('vdi-build-failure-b1').textContent).toContain('Store app')
    expect(screen.getByTestId('vdi-build-failure-b1').textContent).toContain('delete this preparation and start another')
    const pre = screen.getByTestId('vdi-build-detail-b1')
    expect(pre.tagName).toBe('PRE')
    expect(pre.textContent).toBe('<b>SYSPRP</b> Package was installed for a user')
    expect(getComputedStyle(pre).overflow).toBe('auto')
  })

  it('says for the sysprep limit to start from a fresh installation', () => {
    show({ step: 'error', error: 'build_sysprep_limit' })
    expect(screen.getByTestId('vdi-build-failure-b1').textContent).toContain('generalised as often as Microsoft allows')
    expect(screen.getByTestId('vdi-build-failure-b1').textContent).toContain('fresh installation')
  })

  it.each([
    'build_copy_failed', 'build_copy_missing', 'build_boot_failed', 'build_timeout', 'build_not_windows', 'build_home_edition', 'build_unsupported_windows',
    'build_domain_joined', 'build_bitlocker', 'build_sysprep_failed', 'build_sysprep_limit', 'build_interrupted', 'build_convert_failed', 'build_unreachable',
    'build_connection_gone', 'build_vdc_gone', 'not_enough_space', 'build_stopped', 'build_locked_copy', 'build_stop_failed', 'build_sysprep_timeout', ...LINUX_BUILD_ERRORS,
  ])('says %s in words', (code) => {
    show({ step: 'error', error: code })
    expect(screen.getByTestId('vdi-build-failure-b1').textContent).not.toContain(code)
  })

  it('says after a sysprep timeout to start another preparation, once', () => {
    show({ step: 'error', error: 'build_sysprep_timeout' })
    const text = screen.getByTestId('vdi-build-failure-b1').textContent!
    expect(text).toContain('within 30 minutes')
    expect(text.match(/start another/g)).toHaveLength(1)
  })

  it.each([
    ['build_stopped', /shut off in an unexpected way/],
    ['build_interrupted', /moved to another node.*its notes or its cloud-init drive were changed.*leave the copy and its cloud-init drive alone/],
    ['build_stop_failed', /shutdown of the copy failed/],
  ])('says only what is still true of %s', (error, text) => {
    show({ step: 'error', error })
    const failure = screen.getByTestId('vdi-build-failure-b1').textContent!
    expect(failure).toMatch(text)
    expect(failure).not.toMatch(/10 minutes|before Windows was ready/)
  })

  it.each([
    ['build_linux_incomplete', 'gnome-shell, dconf', 'Missing: gnome-shell, dconf'],
    ['build_linux_incomplete', 'guest-exec', 'Missing: the right of the QEMU agent to run commands'],
    ['build_seal_failed', 'ssh_keys, machine_id', 'Still there: SSH keys of the VM, system identifier'],
    ['build_seal_failed', 'ssh_keys machine_id', 'Still there: SSH keys of the VM, system identifier'],
    ['build_seal_failed', 'leases: PermissionError 0x0000000d', 'Could not be erased: DHCP leases'],
    ['build_seal_failed', 'packages: packages_busy 0x00000001', 'let the updates finish'],
    ['build_seal_failed', 'user_secrets: link 0x00000000', 'Replace that link with the folder or the file itself'],
    ['build_seal_failed', 'user_secrets: other_file_system 0x00000000', 'or has another disk mounted in it'],
    ['build_seal_failed', 'processes: TimeoutExpired 0x00000000', 'Still there: programs of the users still running'],
    ['build_seal_failed', 'processes: still_running 0x00000000', 'Still there: programs of the users still running'],
    ['build_seal_failed', 'processes: link 0x00000000', 'Replace that link'],
    ['build_seal_failed', 'calm: still_running 0x00000000', 'A service of the copy did not stop'],
    // Words of what was left, of a copy that ran again.
    ['build_interrupted', 'machine_id, journal', 'Still there: system identifier, logs'],
    ['build_interrupted', 'user_secrets: link 0x00000000', 'Replace that link'],
    ['build_interrupted', 'not_started', 'The copy restarted after it was cleaned'],
    ['build_interrupted', 'cloud_drive_changed', 'The cloud-init drive of the copy was added or removed'],
    // The same word of a copy that never was: only the audit log knows.
    ['build_seal_timeout', 'not_started', 'The details are in the audit log'],
    ['build_interrupted', 'IMAGE_STATE_COMPLETE', 'The details are in the audit log'],
    ['build_sysprep_failed', 'agent_refused', 'The QEMU agent refused the command'],
    ['build_seal_failed', 'processes, journal', 'Still there: programs of the users still running, logs'],
    ['build_seal_failed', 'settings: link 0x00000001', 'home or system folder'],
    ['build_seal_failed', 'seal: timeout 0x00000001', 'The cleaning took too long'],
    ['build_timeout', 'agent_refused', 'The QEMU agent refused the command'],
    ['build_timeout', 'system_starting', 'had not finished starting'],
    ['build_timeout', 'system_initializing', 'had not finished starting'],
    ['build_timeout', 'system_maintenance', 'did not start normally'],
    ['build_timeout', 'system_offline', 'did not start normally'],
    // What this screen has no words for is in the audit log.
    ['build_seal_failed', 'disk: OSError 0x00000005', 'The details are in the audit log'],
    ['build_seal_failed', 'ssh_keys, something_new', 'The details are in the audit log'],
    ['build_linux_incomplete', 'something-new', 'The details are in the audit log'],
    ['build_timeout', 'unreadable_answer', 'The details are in the audit log'],
  ])('says in words the detail of %s: %s', (error, errorDetail, text) => {
    show({ step: 'error', error, errorDetail })
    const failure = screen.getByTestId('vdi-build-failure-b1').textContent!
    expect(failure).toContain(text)
    expect(failure).not.toMatch(/0x|[a-z]_[a-z]|guest-exec|something/)
    expect(screen.queryByTestId('vdi-build-detail-b1')).toBeNull()
  })

  const failureOf = (over: Partial<typeof BUILD>) => {
    show({ step: 'error', ...over })
    return screen.getByTestId('vdi-build-failure-b1').textContent!
  }

  it.each([
    ['system_starting', 'Start the source', /guest agent/],
    ['system_maintenance', 'Start the source', /guest agent/],
    ['agent_refused', 'allow it to run commands', /guest agent is installed/],
    [null, 'Check that the QEMU guest agent is installed', /Start the source/],
  ])('says what to do about a copy that was not ready, as it answered: %s', (errorDetail, text, never) => {
    const failure = failureOf({ error: 'build_timeout', errorDetail })
    expect(failure).toContain(text)
    expect(failure).not.toMatch(never)
  })

  it('tells who has an agent that refuses Sysprep to let it run commands, not to look for an application', () => {
    const failure = failureOf({ error: 'build_sysprep_failed', errorDetail: 'agent_refused' })
    expect(failure).toContain('allow it to run commands')
    expect(failure).not.toMatch(/Store/)
  })

  it('has the source started as its copy was, without a network, and shut down before another preparation', () => {
    expect(failureOf({ error: 'build_timeout', errorDetail: 'system_starting' })).toMatch(/Start the source without a network.*then shut it down/)
  })

  it('does not say that a copy is generalised when its shutdown failed: it may have run again', () => {
    expect(failureOf({ error: 'build_stop_failed' })).not.toMatch(/generalised/)
  })

  it.each(['linux', 'windows'])('says what to take out of the %s source of a copy that reaches its host, then to start another', (system) => {
    expect(failureOf({ error: 'build_host_access', system })).toMatch(/Proxmox host.*Remove from the source the shares.*QEMU arguments.*start another/)
  })

  it('says why the cleaning failed, then to start another preparation, and only then what to do if it fails again', () => {
    const failure = failureOf({ error: 'build_seal_failed', errorDetail: 'packages: packages_busy 0x00000001' })
    expect(failure).toMatch(/The generalisation failed.*let the updates finish.*Fix the cause, delete this preparation and start another\. If it happens again, start from a freshly installed VM\.$/)
    expect(failure.match(/start another/g)).toHaveLength(1)
  })

  it.each([['linux', true], ['windows', false], [null, false]])('names the files of a Linux domain for %s: %s', (system, named) => {
    const failure = failureOf({ error: 'build_domain_joined', system })
    expect(failure).toContain('Take the source out of the domain.')
    expect(failure.includes('/etc/krb5.keytab')).toBe(named)
  })

  it('says only once to start another preparation after a cleaning without an answer', () => {
    show({ step: 'error', error: 'build_seal_timeout' })
    expect(screen.getByTestId('vdi-build-failure-b1').textContent!.match(/start another/g)).toHaveLength(1)
  })

  it.each(LOCALES)('leaves no code in %s', (locale, messages) => {
    const builds = LINUX_BUILD_ERRORS.map(error => ({ ...BUILD, id: error, system: 'linux', step: 'error', error, errorDetail: error === 'build_linux_incomplete' ? 'guest-exec' : error === 'build_seal_failed' ? 'user_secrets, dbus_id' : null }))
    renderWithProviders(<>{builds.map(b => <BuildFailure key={b.id} build={b} />)}</>, { locale, messages })
    for (const { id } of builds) {
      const texts = [...screen.getByTestId(`vdi-build-failure-${id}`).querySelectorAll('p')].map(p => p.textContent!)
      expect(texts[0], id).toBe(messages.vdi.errors[id])
      expect(texts.at(-1), id).toContain(messages.vdi.remedies[id])
      expect(screen.getByTestId(`vdi-build-failure-${id}`).textContent, id).not.toMatch(/[a-z]_[a-z]|guest-exec|vdi\./)
    }
  })

  it('names the VM to unlock and remove for a locked copy', () => {
    show({ step: 'error', error: 'build_locked_copy' })
    expect(screen.getByTestId('vdi-build-failure-b1').textContent).toContain('qm unlock 900')
  })

  it('shows a code it does not know beside a sentence, never alone', () => {
    show({ step: 'error', error: 'build_from_the_future' })
    const failure = screen.getByTestId('vdi-build-failure-b1')
    expect(failure.textContent).toContain('The operation failed')
    expect(within(failure).getByText('build_from_the_future').tagName).toBe('SPAN')
  })

  it('lets the log be reached from the keyboard, and names it', () => {
    show({ step: 'error', error: 'build_sysprep_failed', errorDetail: 'log' })
    const log = screen.getByRole('region', { name: 'Sysprep log of win11-rdp' })
    expect(log.getAttribute('tabindex')).toBe('0')
  })
})

describe('TemplateBuildDialog', () => {
  const VMS = { data: { vms: [
    { connId: 'c1', vmid: '125', node: 'pve1', name: 'w2025', type: 'qemu', status: 'stopped', template: false, ostype: 'win11' },
    { connId: 'c1', vmid: '126', node: 'pve1', name: 'running-win', type: 'qemu', status: 'running', template: false, ostype: 'win11' },
    { connId: 'c1', vmid: '127', node: 'pve1', name: 'deb', type: 'qemu', status: 'stopped', template: false, ostype: 'l26' },
    { connId: 'c1', vmid: '128', node: 'pve1', name: 'ct', type: 'lxc', status: 'stopped', template: false },
    { connId: 'c1', vmid: '129', node: 'pve1', name: 'tpl', type: 'qemu', status: 'stopped', template: true, ostype: 'win11' },
    { connId: 'c1', vmid: '131', node: 'pve1', name: 'bsd', type: 'qemu', status: 'stopped', template: false, ostype: 'other' },
    { connId: 'c1', vmid: '132', node: 'pve1', name: 'unread', type: 'qemu', status: 'stopped', template: false, ostype: null },
    { connId: 'c2', vmid: '130', node: 'pve9', name: 'elsewhere', type: 'qemu', status: 'stopped', template: false, ostype: 'win11' },
  ] } }
  const open = (result: { code: string; violations?: string[] } | null = null) => {
    swr.answer = VMS
    const onSubmit = vi.fn(async (_body: unknown) => result)
    const onClose = vi.fn()
    renderWithProviders(<TemplateBuildDialog open options={OPTIONS} onClose={onClose} onSubmit={onSubmit} />)
    return { onSubmit, onClose }
  }
  const start = () => screen.getByRole('button', { name: 'Start' }) as HTMLButtonElement
  const pick = () => {
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Source VM' }))
    return screen.getAllByRole('option')
  }
  const fill = () => {
    fireEvent.click(pick()[0])
    fireEvent.change(screen.getByLabelText('Template name'), { target: { value: 'win11-rdp' } })
  }

  it('sends the note, and none when it is empty', async () => {
    const { onSubmit } = open()
    fill()
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: ' Office 2024 ' } })
    fireEvent.click(start())
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ note: 'Office 2024' })))
    cleanup()
    const again = open()
    fill()
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: '  ' } })
    fireEvent.click(start())
    await waitFor(() => expect(again.onSubmit).toHaveBeenCalled())
    expect(again.onSubmit.mock.calls[0][0]).not.toHaveProperty('note')
  })

  it('says the source must be off and is never modified, and the copy stays off the network', () => {
    open()
    const text = screen.getByRole('dialog').textContent
    expect(text).toContain('The VM must be off. It is never modified.')
    expect(text).toContain('The copy stays off the network')
    expect(text).not.toMatch(/minutes/)
  })

  it('offers the VMs of the chosen cluster with their system, and only lets one be chosen that is off', () => {
    open()
    const options = pick()
    expect(options.map(o => o.getAttribute('aria-label'))).toEqual([
      'w2025 \u00b7 #125 \u00b7 pve1 \u00b7 Windows',
      'running-win \u00b7 #126 \u00b7 pve1 \u00b7 Windows \u00b7 not off',
      'deb \u00b7 #127 \u00b7 pve1 \u00b7 Linux',
      'bsd \u00b7 #131 \u00b7 pve1 \u00b7 neither Windows nor Linux',
      // Its settings were not read yet: the server is the one to say.
      'unread \u00b7 #132 \u00b7 pve1 \u00b7 unknown system',
    ])
    expect(options.map(o => o.getAttribute('aria-disabled'))).toEqual(['false', 'true', 'false', 'false', 'false'])
    // The same, as it is seen: each with the glyph of the machine, of its node and of its system.
    expect(options[1].textContent).toBe('running-win#126not offpve1Windows')
    expect(options[1].querySelector('.ri-computer-line')).toBeTruthy()
    expect([...options[1].querySelectorAll('img')].map(i => i.getAttribute('src'))).toEqual([expect.stringMatching(/proxmox-logo/), '/images/vendors/windows.svg'])
  })

  it('starts on a cluster that answers, and shows which does not', () => {
    const options = { ...OPTIONS, connections: [{ id: 'dr', name: 'PVE-DR', online: false }, { id: 'c1', name: 'PVE-PROD', online: true }] }
    renderWithProviders(<TemplateBuildDialog open options={options} onClose={vi.fn()} onSubmit={vi.fn()} />)
    const cluster = screen.getByRole('combobox', { name: 'Cluster' })
    expect(cluster.textContent).toBe('PVE-PROD')
    fireEvent.mouseDown(cluster)
    const list = within(screen.getByRole('listbox'))
    expect([list.getByTestId('vdi-cluster-dr-dot'), list.getByTestId('vdi-cluster-c1-dot')].map(d => d.getAttribute('data-status'))).toEqual(['offline', 'online'])
  })

  it('lets the server judge a VM listed as another system, whose type may have been corrected since', async () => {
    const { onSubmit } = open({ code: 'source_unsupported_system' })
    fireEvent.click(pick()[3])
    fireEvent.change(screen.getByLabelText('Template name'), { target: { value: 'corrected' } })
    fireEvent.click(start())
    expect((await screen.findByRole('alert')).textContent).toContain('correct the OS type in its options')
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ sourceVmid: 131 })
  })

  it('reaches a VM that cannot be chosen from the keyboard, without choosing it', () => {
    open()
    const input = screen.getByRole('combobox', { name: 'Source VM' }) as HTMLInputElement
    const options = pick()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1].id)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(input.value).toBe('')
  })

  it('helps with the system of the chosen machine', () => {
    open()
    const help = () => screen.getByRole('combobox', { name: 'Source VM' }).getAttribute('aria-describedby')!.split(' ').map(id => document.getElementById(id)?.textContent).join(' ')
    expect(help()).toContain('QEMU guest agent installed and enabled')
    fireEvent.click(pick()[2])
    expect(help()).toMatch(/Debian 13.*GNOME.*run commands.*accounts and their files.*every desktop, without their SSH keys and password keyring.*freshly installed/)
    fireEvent.click(pick()[0])
    expect(help()).not.toMatch(/GNOME/)
  })

  it('sends a Linux source as any other: the server reads its system', async () => {
    const { onSubmit, onClose } = open()
    fireEvent.click(pick()[2])
    fireEvent.change(screen.getByLabelText('Template name'), { target: { value: 'deb13-vdi' } })
    fireEvent.click(start())
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toEqual({ connectionId: 'c1', sourceVmid: 127, sourceNode: 'pve1', name: 'deb13-vdi' })
  })

  it.each(LOCALES)('says in %s what each system needs, and why a source is refused', async (locale, messages) => {
    swr.answer = VMS
    for (const code of ['source_is_desktop', 'source_unsupported_system', 'source_host_access', 'connection_no_audit']) {
      const { unmount } = renderWithProviders(<TemplateBuildDialog open options={OPTIONS} onClose={vi.fn()} onSubmit={vi.fn(async () => ({ code }))} />, { locale, messages })
      const t = messages.vdi.templates
      fireEvent.mouseDown(screen.getByRole('combobox', { name: t.source }))
      fireEvent.click(screen.getAllByRole('option')[2])
      expect(screen.getByText(t.vmHelpLinux)).toBeTruthy()
      fireEvent.change(screen.getByLabelText(t.newName), { target: { value: 'deb13' } })
      fireEvent.click(screen.getByRole('button', { name: t.start }))
      expect((await screen.findByRole('alert')).textContent).toBe(messages.vdi.errors[code])
      unmount()
    }
  })

  it('sends the source and the name, then closes', async () => {
    const { onSubmit, onClose } = open()
    expect(start().disabled).toBe(true)
    fill()
    fireEvent.click(start())
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toEqual({ connectionId: 'c1', sourceVmid: 125, sourceNode: 'pve1', name: 'win11-rdp' })
  })

  it('refuses a name Proxmox would not take', () => {
    open()
    fill()
    fireEvent.change(screen.getByLabelText('Template name'), { target: { value: 'win 11' } })
    expect(start().disabled).toBe(true)
  })

  it.each([
    ['source_running', /Shut the VM down/],
    ['source_not_qemu', /container/i],
    ['source_is_template', /already a template/],
    ['source_is_desktop', /application server, or a desktop that was already used/],
    ['source_unsupported_system', /neither Windows nor Linux/],
    ['connection_no_audit', /does not see every task of this Proxmox.*Sys\.Audit/],
    ['source_host_access', /reaches, or could reach, a folder, a disk or a device of the Proxmox host.*remove the shares/],
    ['source_no_agent', /QEMU agent/],
    ['name_taken', /VM or a preparation already has this name/],
    ['storage_not_allowed', /storage cannot be used/],
    ['storage_no_template', /cannot hold a template/],
    ['vmid_range_full', /VMID/],
    ['vmid_scan_failed', /VMID/],
    ['clone_refused', /ProxCenter log/],
    ['inventory_unavailable', /inventory/],
    ['not_enough_space', /free space/],
    ['vdc_required', /vDC/],
  ])('says the refusal %s', async (code, text) => {
    open({ code })
    fill()
    fireEvent.click(start())
    expect((await screen.findByRole('alert')).textContent).toMatch(text)
  })

  it('forgets a refusal when the selection changes', async () => {
    open({ code: 'name_taken' })
    fill()
    fireEvent.click(start())
    await screen.findByRole('alert')
    fireEvent.change(screen.getByLabelText('Template name'), { target: { value: 'other' } })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each([null, { code: 'name_taken' }])('drops the answer %j to a dialog closed and reopened meanwhile', async (answer) => {
    swr.answer = VMS
    let release = () => {}
    const onSubmit = vi.fn(() => new Promise<typeof answer>(resolve => { release = () => resolve(answer) }))
    const onClose = vi.fn()
    const dialog = (open: boolean) => <TemplateBuildDialog open={open} options={OPTIONS} onClose={onClose} onSubmit={onSubmit} />
    const { rerender } = renderWithProviders(dialog(true))
    fill()
    fireEvent.click(start())
    rerender(dialog(false))
    rerender(dialog(true))
    await act(async () => { release() })
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says that the machine is not in the chosen vDC, has moved, or may not be cloned', async () => {
    swr.answer = VMS
    const options = { ...OPTIONS, vdcs: [{ id: 'v1', name: 'Gold', connectionId: 'c1', networks: [] }, { id: 'v2', name: 'Silver', connectionId: 'c1', networks: [] }] }
    renderWithProviders(<TemplateBuildDialog open options={options as any} onClose={vi.fn()} onSubmit={vi.fn(async () => ({ code: 'not_found' }))} />)
    fill()
    fireEvent.click(start())
    expect((await screen.findByRole('alert')).textContent).toContain('not in the chosen vDC, has moved to another node, or you are not allowed to clone it')
  })

  it('says why no VM is offered', () => {
    swr.answer = { data: { vms: [] } }
    renderWithProviders(<TemplateBuildDialog open options={OPTIONS} onClose={vi.fn()} onSubmit={vi.fn()} />)
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Source VM' }))
    expect(screen.getByText('No VM to offer: only the QEMU VMs of this cluster that you may see are listed, templates excluded.')).toBeTruthy()
  })

  it('gives the figures of a quota refusal', async () => {
    open({ code: 'quota_exceeded', violations: ['vCPU: 12 / 8'] })
    fill()
    fireEvent.click(start())
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('quota')
    expect(alert.textContent).toContain('vCPU: 12 / 8')
  })
})

describe('TenantNetworksCard', () => {
  const ROWS = [{ tenantId: 't1', name: 'Acme', networks: ['10.1.0.0/24'], updatedAt: null }, { tenantId: 't2', name: 'Beta', networks: [] as string[], updatedAt: null }]
  const open = async (result: unknown) => {
    const onSave = vi.fn(async (_tenantId: string, _networks: string[]) => result as never)
    renderWithProviders(<TenantNetworksCard tenants={ROWS} onSave={onSave} />)
    fireEvent.click(within(screen.getByTestId('vdi-tenant-networks-t1')).getByRole('button', { name: 'Edit' }))
    return { onSave, dialog: within(await screen.findByRole('dialog')) }
  }

  it('lists the networks of each tenant, and saves what is typed', async () => {
    const { onSave, dialog } = await open({ ok: true, outsidePools: [] })
    expect(screen.getByText('No network: no RDP pool possible')).toBeTruthy()
    fireEvent.change(dialog.getByLabelText('Networks'), { target: { value: '10.2.0.0/24\n10.3.0.0/24' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('t1', ['10.2.0.0/24', '10.3.0.0/24']))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('names the pools left outside the list', async () => {
    const { dialog } = await open({ ok: true, outsidePools: [{ id: 'p1', name: 'sales' }, { id: 'p2', name: 'dev' }] })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    expect((await screen.findByText(/sales, dev/)).textContent).toContain('refused')
  })

  it('keeps the dialog open on a refusal', async () => {
    const { dialog } = await open({ ok: false, code: 'network_too_wide' })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    expect((await dialog.findByRole('alert')).textContent).toMatch(/too wide/)
  })
})

describe('SessionDialog RDP events', () => {
  it.each([
    ['vdi.session.credentials', 'Sign-in to the desktop passed to the portal'],
    ['vdi.desktop.certificate_accept', 'Desktop certificate accepted'],
    ['vdi.desktop.address_refused', 'Desktop address refused'],
    ['vdi.desktop.prepare', 'Desktop prepared for RDP'],
    ['vdi.desktop.domain_join', 'Desktop joined to the domain'],
    ['vdi.desktop.domain_leave', 'Desktop removed from the domain'],
    ['vdi.desktop.account', 'Account of the desktop changed'],
    ['vdi.template.build', 'Template preparation'],
  ])('labels %s', (action, label) => {
    swr.answer = { data: {
      session: { id: 's1', desktopId: 'd1', desktopName: 'vdi-sales-1', vmid: 121, poolId: 'p1', poolName: 'sales', vdiUserId: 'alice', vdiUserEmail: 'alice@x.test', vdiUserName: null, protocol: 'rdp', clientIp: null, startedAt: '2026-12-01T10:00:00Z', endedAt: null, closeReason: null, lastSeenAt: '2026-12-01T10:00:00Z', durationSeconds: 5 },
      desktop: { id: 'd1', name: 'vdi-sales-1', vmid: 121, node: 'pve1', poolId: 'p1', poolName: 'sales', power: 'running' },
      user: { email: 'alice@x.test', displayName: null, realmName: 'corp', realmKind: 'ldap' }, portal: null,
      client: { ip: null, userAgent: null, browser: null },
      timeline: [{ at: '2026-12-01T10:00:00Z', action, label: 'raw label' }],
    } }
    renderWithProviders(<SessionDialog sessionId='s1' onClose={vi.fn()} onViewDesktop={vi.fn()} />)
    expect(screen.getByText(label)).toBeTruthy()
  })
})

describe('PoolDialog keeps what is being typed', () => {
  const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement
  const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } })
  const twoTemplates = { ...WIN_OPTIONS, templates: [WIN_OPTIONS.templates[0], { ...WIN_OPTIONS.templates[0], vmid: 28800, name: 'win2025' }] }

  it('when the options are read again under the dialog', async () => {
    const onSubmit = vi.fn(async (_body: unknown) => null)
    const dialog = (options: typeof twoTemplates) => <PoolDialog open options={options} onClose={vi.fn()} onSubmit={onSubmit} />
    const { rerender } = renderWithProviders(dialog(twoTemplates))
    type('Name', 'sales')
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Template' }))
    fireEvent.click(screen.getByRole('option', { name: /win2025/ }))
    type('Desktop names', 'bureau-{n}')
    type('Maximum', '9')
    type('Spare', '3')
    type('Desktop networks', '10.9.0.0/24')
    fireEvent.click(screen.getByLabelText('Active'))
    rerender(dialog({ ...twoTemplates, templates: [...twoTemplates.templates] }))
    fireEvent.click(saveButton())
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      name: 'sales', templateVmid: 28800, namePattern: 'bureau-{n}', maxSize: 9, spareCount: 3, desktopNetworks: ['10.9.0.0/24'], enabled: false,
    })
  })

  it('and still takes its location and template from options that arrive late', () => {
    const dialog = (options: typeof WIN_OPTIONS | null) => <PoolDialog open options={options} onClose={vi.fn()} onSubmit={vi.fn()} />
    const { rerender } = renderWithProviders(dialog(null))
    rerender(dialog(WIN_OPTIONS))
    expect(screen.getByRole('combobox', { name: 'Cluster' }).textContent).toBe('PVE-PROD')
    expect(screen.getByRole('combobox', { name: 'Template' }).textContent).toContain('win11-tpl')
  })

})

describe('DesktopsTable says one thing at a time', () => {
  const base = { id: 'd1', poolId: 'p1', vmid: 121, node: 'pve1', name: 'vdi-sales-1', state: 'error', power: 'stopped', assignedVdiUserId: null, assignedVdiUser: null, lastSessionEndAt: null, error: null as string | null, createdAt: '', rdpReady: false }
  const show = (over: Partial<typeof base>) => renderWithProviders(<DesktopsTable desktops={[{ ...base, ...over }]} vdiUsers={OPTIONS.vdiUsers} rdp onAction={vi.fn()} />)

  it('adds to rebuild the desktop after fixing the cause', () => {
    show({ error: 'rdp_no_address' })
    expect(screen.getByTestId('vdi-remedy-rdp_no_address').textContent).toContain('Then rebuild the desktop.')
  })

  it.each(['rdp_not_generalized', 'rdp_not_windows', 'rdp_linux_incomplete', 'rdp_apps_needs_server'])('does not offer to rebuild after %s', (error) => {
    show({ error })
    expect(screen.getByTestId(`vdi-remedy-${error}`).textContent).not.toMatch(/rebuild/i)
  })

  it('says what to do for a vanished VM', () => {
    show({ error: 'vm_missing' })
    expect(screen.getByTestId('vdi-remedy-vm_missing').textContent).toContain('If the VM comes back, the desktop comes back with it. Otherwise, delete the desktop.')
  })

  it('shows a code it does not know beside a sentence', () => {
    show({ error: 'from_the_future' })
    expect(screen.getByTestId('vdi-desktop-d1-state').textContent).toContain('The operation failed')
    expect(within(screen.getByTestId('vdi-desktop-d1-state')).getByText('from_the_future')).toBeTruthy()
  })

  it('says that the certificate button opens a menu', () => {
    show({ state: 'ready', rdpReady: true })
    expect(screen.getByRole('button', { name: 'More actions' }).getAttribute('aria-haspopup')).toBe('menu')
  })
})

describe('VdiOverview alerts', () => {
  it.each([
    ['domain_unreachable', 'Domain corp does not answer'], ['domain_certificate', 'Domain corp: the certificate of its controller is refused'],
    ['domain_refused', 'Domain corp refuses its service account'], ['domain_locked', 'Domain corp: its service account is locked'],
  ] as const)('names a domain that cannot be used: %s', (kind, text) => {
    renderWithProviders(<VdiOverview overview={{ ...OVERVIEW, alerts: [{ kind, domainId: 'dom1', name: 'corp' }] }} />)
    expect(screen.getByTestId(`vdi-alert-${kind}`).textContent).toBe(text)
  })

  it('counts the computers that cannot leave their domain', () => {
    for (const [count, text] of [[1, 'Pool sales: 1 computer cannot leave the domain'], [12, 'Pool sales: 12 computers cannot leave the domain']] as const) {
      renderWithProviders(<VdiOverview overview={{ ...OVERVIEW, alerts: [{ kind: 'computers_stuck', poolId: 'p1', name: 'sales', count }] }} />)
      expect(screen.getByTestId('vdi-alert-computers_stuck').textContent).toBe(text)
      // The tile above says it too.
      expect(screen.getAllByText(text)).toHaveLength(2)
      cleanup()
    }
  })

  it('shows a code it does not know without parentheses inside parentheses', () => {
    renderWithProviders(<VdiOverview overview={{ ...OVERVIEW, alerts: [{ kind: 'pool_error', poolId: 'p1', name: 'sales', code: 'from_the_future' }] }} />)
    const text = screen.getByTestId('vdi-alert-pool_error').textContent!
    expect(text).toContain('(The operation failed from_the_future)')
    expect(text.match(/\(/g)).toHaveLength(1)
  })
})

describe('PoolDialog Windows account', () => {
  const DOMAINS = [{ id: 'dom1', name: 'Head office' }, { id: 'dom2', name: 'Factory' }]
  const RDP_POOL = { ...POOL, protocols: ['rdp'], desktopNetworks: ['10.1.0.0/24'], counts: { ...POOL.counts, total: 0 } }
  const open = (props: Partial<React.ComponentProps<typeof PoolDialog>> = {}) => {
    const onSubmit = vi.fn(async (_body: unknown): Promise<string | null> => null)
    renderWithProviders(<PoolDialog open options={{ ...WIN_OPTIONS, allowedNetworks: ['10.1.0.0/24'], domains: DOMAINS }} onClose={vi.fn()} onSubmit={onSubmit} {...props} />)
    if (!props.pool) fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    return onSubmit
  }
  const automatic = () => screen.getByRole('radio', { name: 'Automatic' }) as HTMLInputElement
  const ofDomain = () => screen.getByRole('radio', { name: 'Of the domain' }) as HTMLInputElement
  const sent = async (onSubmit: ReturnType<typeof open>) => {
    fireEvent.click(saveButton())
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    return onSubmit.mock.calls[0][0] as Record<string, unknown>
  }

  it('is asked for a Windows pool, automatic to begin with', async () => {
    const onSubmit = open()
    expect(screen.getByRole('radiogroup', { name: 'Windows account of the users' })).toBeTruthy()
    expect(automatic().checked).toBe(true)
    expect(screen.queryByRole('combobox', { name: 'Domain' })).toBeNull()
    expect(await sent(onSubmit)).not.toHaveProperty('domainId')
  })

  it('takes one of the domains offered, and says what its networks need', async () => {
    const onSubmit = open()
    fireEvent.click(ofDomain())
    expect(screen.getByText(/give the desktops a DNS server that knows the domain/)).toBeTruthy()
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Domain' }))
    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(['Head office', 'Factory'])
    fireEvent.click(screen.getByRole('option', { name: 'Factory' }))
    expect(await sent(onSubmit)).toMatchObject({ domainId: 'dom2' })
  })

  it('says why the domain cannot be chosen when none is offered', () => {
    open({ options: { ...WIN_OPTIONS, domains: [] } })
    expect(ofDomain().disabled).toBe(true)
    expect(document.getElementById(ofDomain().getAttribute('aria-describedby')!)?.textContent).toMatch(/No domain to choose/)
  })

  it('can change while the pool has no desktop, and is sent only then', async () => {
    const onSubmit = open({ pool: { ...RDP_POOL, domainId: 'dom1' } })
    expect(ofDomain().checked).toBe(true)
    expect(screen.getByRole('combobox', { name: 'Domain' }).textContent).toBe('Head office')
    fireEvent.click(automatic())
    expect(await sent(onSubmit)).toMatchObject({ domainId: null })
    cleanup()
    const untouched = open({ pool: { ...RDP_POOL, domainId: 'dom1' } })
    expect(await sent(untouched)).not.toHaveProperty('domainId')
  })

  it('is locked, and says why, once the pool has a desktop', async () => {
    const onSubmit = open({ pool: { ...RDP_POOL, domainId: 'dom1', counts: { ...POOL.counts, total: 1 } } })
    expect(automatic().disabled).toBe(true)
    expect(ofDomain().disabled).toBe(true)
    expect(screen.getByRole('combobox', { name: 'Domain' }).getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByText(/This pool has desktops: its Windows account can no longer change/)).toBeTruthy()
    // Still in its domain, so still said, and nothing of it is sent.
    expect(await sent(onSubmit)).not.toHaveProperty('domainId')
  })

  it('counts a desktop being deleted, as the server does', () => {
    open({ pool: { ...RDP_POOL, counts: { ...POOL.counts, total: 1, ready: 0, assigned: 0, deleting: 1 } } })
    expect(ofDomain().disabled).toBe(true)
  })

  it('keeps the domain of a pool that is no longer offered', () => {
    open({ pool: { ...RDP_POOL, domainId: 'gone' } })
    expect(ofDomain().checked).toBe(true)
    expect(screen.getByRole('combobox', { name: 'Domain' }).textContent).toBe('Domain not available to you')
  })

  it('does not say so before the domains offered are known', () => {
    open({ pool: { ...RDP_POOL, domainId: 'gone' }, options: null })
    expect(screen.queryByText(/not available to you/)).toBeNull()
    expect(document.body.textContent).not.toContain('gone')
  })

  it.each([['domain_not_found', /no longer available/], ['pool_has_desktops', /has desktops.*create another pool/i]])('says %s in words', async (code, text) => {
    open({ onSubmit: async () => code })
    fireEvent.click(saveButton())
    expect((await screen.findByRole('alert')).textContent).toMatch(text)
  })
})

describe('A pool in a domain', () => {
  const desktop = { id: 'd1', poolId: 'p1', vmid: 121, node: 'pve1', name: 'vdi-1', state: 'assigned', power: 'stopped', assignedVdiUserId: 'alice', assignedVdiUser: { email: 'alice@x.test', name: null }, lastSessionEndAt: null, error: null as string | null, createdAt: '', rdpReady: true }
  const show = (over: Record<string, unknown>) => renderWithProviders(<DesktopsTable desktops={[{ ...desktop, ...over }]} vdiUsers={OPTIONS.vdiUsers} rdp onAction={vi.fn()} />)

  it('names the domain in the list of pools', () => {
    renderWithProviders(<PoolsTable pools={[{ ...POOL, domainId: 'dom1' }]} options={{ ...OPTIONS, domains: [{ id: 'dom1', name: 'Head office' }] }} onEdit={vi.fn()} onDelete={vi.fn()} onForget={vi.fn()} />)
    expect(within(screen.getByTestId('vdi-pool-p1')).getByText('Head office')).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'Domain' })).toBeTruthy()
  })

  it('says that a domain is not one of the reader, once those are known', () => {
    const show = (options: any) => renderWithProviders(<PoolsTable pools={[{ ...POOL, domainId: 'gone' }]} options={options} onEdit={vi.fn()} onDelete={vi.fn()} onForget={vi.fn()} />)
    show({ ...OPTIONS, domains: [] })
    expect(screen.getByText('Domain not available to you')).toBeTruthy()
    expect(document.body.textContent).not.toContain('gone')
    cleanup()
    show(null)
    expect(screen.queryByText(/not available to you/)).toBeNull()
  })

  it('shows the domain account of the user of a desktop', () => {
    show({ domainAccount: 'alice' })
    expect(screen.getByText('Domain account: alice')).toBeTruthy()
    cleanup()
    show({ domainAccount: null })
    expect(screen.queryByText(/Domain account/)).toBeNull()
  })

  it('names the DNS server of the desktops as the thing to check when the domain is not found', () => {
    show({ state: 'error', error: 'rdp_domain_not_found', rdpReady: false })
    expect(screen.getByTestId('vdi-remedy-rdp_domain_not_found').textContent).toMatch(/Check the DNS server that the pool's networks give the desktops/)
  })

  it('says for a deleted desktop that its VM is gone, that it is tried again, and what a retired controller asks for', () => {
    show({ state: 'deleting', error: 'ad_unreachable' })
    expect(screen.getByTestId('vdi-desktop-d1-state').textContent).toContain('The VM is gone, its computer still has to leave the domain')
    const todo = screen.getByTestId('vdi-remedy-ad_unreachable').textContent!
    expect(todo).toMatch(/tries again by itself/)
    expect(todo).toMatch(/retired for good/)
    expect(todo).not.toMatch(/rebuild/i)
    cleanup()
    show({ state: 'deleting', error: 'ad_refused' })
    expect(screen.getByTestId('vdi-remedy-ad_refused').textContent).toMatch(/service account/)
  })

  it('offers to forget the computer once its VM is gone, and says before that it stays in the directory, enabled, to be deleted there by hand', () => {
    for (const error of ['ad_unreachable', 'ad_refused']) {
      const onAction = vi.fn()
      renderWithProviders(<DesktopsTable desktops={[{ ...desktop, state: 'deleting', error }]} vdiUsers={[]} rdp onAction={onAction} />)
      expect(screen.getByTestId(`vdi-remedy-${error}`).textContent).toMatch(/gone for good.*Forget this computer/)
      fireEvent.click(screen.getByRole('button', { name: 'Forget this computer' }))
      const dialog = screen.getByRole('dialog')
      expect(dialog.textContent).toContain('Forget vdi-1')
      expect(dialog.textContent).toMatch(/ProxCenter stops trying.*stays in Active Directory, enabled.*by hand/)
      expect(onAction).not.toHaveBeenCalled()
      fireEvent.click(within(dialog).getByRole('button', { name: 'Forget this computer' }))
      expect(onAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'd1' }), 'forget')
      cleanup()
    }
  })

  it('never offers it while a VM may be there', () => {
    for (const over of [{ state: 'deleting' }, { state: 'deleting', error: 'destroy_failed' }, { state: 'error', error: 'ad_unreachable' }, {}]) {
      show(over)
      expect(screen.queryByRole('button', { name: /Forget/ })).toBeNull()
      cleanup()
    }
  })

  const STUCK = [{ id: 'd1', name: 'vdi-1' }, { id: 'd2', name: 'vdi-2' }]
  const showPool = (over: Record<string, unknown>, onForget = vi.fn()) => {
    renderWithProviders(<PoolsTable pools={[{ ...POOL, domainId: 'dom1', ...over }]} options={null} onEdit={vi.fn()} onDelete={vi.fn()} onForget={onForget} />)
    return onForget
  }

  it('says why the deletion of a pool lasts, and forgets all its computers at once, each named first', () => {
    const onForget = showPool({ deletingAt: '2026-12-26T10:00:00Z', stuckComputers: STUCK })
    expect(screen.getByTestId('vdi-pool-p1').textContent).toMatch(/Deleting.*2 computers still in the domain/)
    fireEvent.click(within(screen.getByTestId('vdi-pool-stuck-p1')).getByRole('button', { name: 'Forget these 2 computers' }))
    const dialog = screen.getByRole('dialog')
    for (const { name } of STUCK) expect(within(dialog).getByText(name)).toBeTruthy()
    expect(dialog.textContent).toMatch(/stay in Active Directory, enabled.*by hand/)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Forget these 2 computers' }))
    expect(onForget).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'p1' }), ['d1', 'd2'])
  })

  it('says it of one computer in the singular', () => {
    showPool({ deletingAt: '2026-12-26T10:00:00Z', stuckComputers: STUCK.slice(0, 1) })
    expect(screen.getByTestId('vdi-pool-p1').textContent).toContain('1 computer still in the domain')
    expect(screen.getByRole('button', { name: 'Forget this computer' })).toBeTruthy()
  })

  it('offers it for a pool that is being deleted only', () => {
    for (const over of [{ stuckComputers: STUCK }, { deletingAt: '2026-12-26T10:00:00Z', stuckComputers: [] }]) {
      showPool(over)
      expect(screen.queryByTestId('vdi-pool-stuck-p1')).toBeNull()
      cleanup()
    }
  })

  it('says nothing under the table for another desktop being deleted', () => {
    show({ state: 'deleting', error: null })
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

const DOMAIN: VdiDomainRow = {
  id: 'dom1', name: 'Head office', dnsName: 'corp.test', netbiosName: 'CORP', controllers: ['dc1.corp.test', 'dc2.corp.test'], caPem: null, bindUser: 'svc@corp.test',
  hasPassword: true, computersOu: 'OU=VDI,DC=corp,DC=test', tenants: [{ id: 't1', name: 'Acme' }], state: { status: 'unknown', unusable: [] },
}
const TENANTS = [{ id: 't1', label: 'Acme' }, { id: 't2', label: 'Beta' }]
const PASSED: VdiDomainReport = {
  ok: true, controller: 'dc1.corp.test', names: { dnsName: 'corp.test', netbiosName: 'CORP' }, leftover: null,
  steps: ['connect', 'certificate', 'sign_in', 'names', 'ou', 'create', 'delete'].map(step => ({ step, ok: true })),
}

describe('DomainsCard', () => {
  const show = (props: Partial<React.ComponentProps<typeof DomainsCard>> = {}) => {
    const onDelete = vi.fn(async (_d: VdiDomainRow): Promise<any> => null)
    renderWithProviders(<DomainsCard domains={[DOMAIN]} tenants={TENANTS} tenantsMissing={null} onSave={vi.fn()} onTest={vi.fn()} onDelete={onDelete} {...props} />)
    return onDelete
  }

  it('lists each domain with its DNS name, its controllers and its tenants', () => {
    show({ domains: [DOMAIN, { ...DOMAIN, id: 'dom2', name: 'Lab', tenants: [] }] })
    const row = screen.getByTestId('vdi-domain-dom1').textContent
    for (const text of ['Head office', 'corp.test', 'dc1.corp.test, dc2.corp.test', 'Acme']) expect(row).toContain(text)
    expect(screen.getByTestId('vdi-domain-dom2').textContent).toContain('Nobody: your own pools only')
  })

  it('says that there is none, that they are being read, and that they could not be', () => {
    show({ domains: [] })
    expect(screen.getByText('No domain yet')).toBeTruthy()
    cleanup()
    show({ domains: 'loading' })
    expect(screen.getByRole('progressbar')).toBeTruthy()
    cleanup()
    show({ domains: 'error' })
    expect(screen.getByRole('alert')).toBeTruthy()
  })

  describe('says how each domain does', () => {
    const at = '2026-12-26T09:30:00.000Z'
    const since = new Date(at).toLocaleString('en')
    const state = (s: VdiDomainRow['state']) => { show({ domains: [{ ...DOMAIN, state: s }] }); return screen.getByTestId('vdi-domain-dom1').textContent! }

    it('in its row, without an alert, while it works or was not asked', () => {
      expect(state({ status: 'ok', at, unusable: [] })).toContain(`Last sign-in by ProxCenter: ${since}`)
      cleanup()
      expect(state({ status: 'unknown', unusable: [] })).toContain('Not used yet since this server started, or since it was saved')
      cleanup()
      expect(state({ status: 'ok', at, unusable: ['dc1.corp.test'] })).toContain('Cannot be used: dc1.corp.test')
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it.each([
      ['ad_bind_refused', 'Service account refused', /name and its password.*waits up to an hour/],
      ['ad_account_locked', 'Service account locked', /Unlock it in Active Directory.*after 5 minutes/],
      ['ad_unreachable', 'No answer', /port 636/],
      ['ad_certificate', 'Certificate refused', /CA certificate/],
    ] as const)('when it cannot be used, %s: since when, and what to do', (code, what, todo) => {
      expect(state({ status: 'trouble', code, since: at, at, unusable: [] })).toContain(`${what} since ${since}`)
      const alert = screen.getByTestId('vdi-domain-trouble-dom1').textContent!
      expect(alert).toContain('Head office')
      expect(alert).toMatch(todo)
      expect(alert).toContain(`Last tried: ${since}`)
      expect(alert).not.toContain(code)
    })
  })

  it('deletes after a confirmation, and names the pools in the way', async () => {
    const onDelete = show()
    onDelete.mockResolvedValueOnce({ code: 'domain_in_use', pools: ['sales', 'dev'] })
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    const dialog = within(await screen.findByRole('dialog'))
    expect(dialog.getByText(/Nothing is deleted in Active Directory/)).toBeTruthy()
    fireEvent.click(dialog.getByRole('button', { name: 'Delete' }))
    expect((await dialog.findByRole('alert')).textContent).toContain('sales, dev')
    fireEvent.click(dialog.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(onDelete).toHaveBeenCalledWith(DOMAIN)
  })

  it('stays on the domain it deletes until the answer', async () => {
    const onDelete = show()
    let answer!: (r: unknown) => void
    onDelete.mockReturnValue(new Promise(r => { answer = r }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    const dialog = within(await screen.findByRole('dialog'))
    const button = dialog.getByRole('button', { name: 'Delete' }) as HTMLButtonElement
    fireEvent.click(button)
    fireEvent.click(button)
    expect(onDelete).toHaveBeenCalledTimes(1)
    // The browser takes the focus away from a button that is disabled.
    expect(button.disabled).toBe(false)
    expect(button.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    await act(async () => answer({ code: 'domain_in_use', pools: ['sales'] }))
    expect(dialog.getByRole('alert').textContent).toContain('sales')
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})

describe('DomainDialog', () => {
  const show = (props: Partial<React.ComponentProps<typeof DomainDialog>> = {}) => {
    const onSave = vi.fn(async (_body: unknown): Promise<any> => null)
    const onTest = vi.fn(async (_body: unknown): Promise<any> => ({ ok: true, report: PASSED }))
    const onClose = vi.fn()
    renderWithProviders(<DomainDialog open domain={DOMAIN} tenants={TENANTS} tenantsMissing={null} onClose={onClose} onSave={onSave} onTest={onTest} {...props} />)
    return { onSave, onTest, onClose }
  }
  const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement
  const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } })
  const test = () => fireEvent.click(screen.getByRole('button', { name: 'Test' }))
  const result = () => screen.getByRole('status')
  const failing = (step: string, code: string, over: Partial<VdiDomainReport> = {}) => {
    const i = PASSED.steps.findIndex(s => s.step === step)
    return { ok: true, report: { ...PASSED, ok: false, steps: [...PASSED.steps.slice(0, i), { step, ok: false, code }], names: null, ...over } }
  }

  it('creates a domain from what is typed, its NetBIOS name filled in by the test', async () => {
    const { onSave, onTest } = show({ domain: null })
    type('Name', ' Head office ')
    type('DNS name', 'CORP.test')
    type('Domain controllers', 'DC1.corp.test\n dc2.corp.test\ndc1.corp.test')
    type('OU of the computers', 'OU=VDI,DC=corp,DC=test')
    type('Service account', 'svc@corp.test')
    type('Password', 'p w')
    expect(saveButton().disabled).toBe(true)
    test()
    await waitFor(() => expect(field('NetBIOS name').value).toBe('CORP'))
    const reached = { dnsName: 'corp.test', controllers: ['dc1.corp.test', 'dc2.corp.test'], caPem: null, bindUser: 'svc@corp.test', bindPassword: 'p w', computersOu: 'OU=VDI,DC=corp,DC=test' }
    expect(onTest).toHaveBeenCalledWith({ ...reached, netbiosName: '' })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Beta' }))
    fireEvent.click(saveButton())
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ ...reached, name: 'Head office', netbiosName: 'CORP', tenantIds: ['t2'] }))
  })

  it('never fills the password, and says one is stored', () => {
    show()
    expect(field('Password').value).toBe('')
    expect(field('Password').type).toBe('password')
    expect(field('Password').autocomplete).toBe('new-password')
    expect(screen.getByText('Already stored. Leave empty to keep it.')).toBeTruthy()
  })

  it('sends only what changed', async () => {
    const { onSave, onClose } = show()
    type('Name', 'HQ')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Beta' }))
    fireEvent.click(saveButton())
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ name: 'HQ', lendTo: ['t2'] }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('sends the loans changed here only', async () => {
    const { onSave } = show()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Acme' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Beta' }))
    fireEvent.click(saveButton())
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ lendTo: ['t2'], withdrawFrom: ['t1'] }))
  })

  it('forgets a NetBIOS name the test filled in, not one that was typed, when the DNS name changes', async () => {
    const { onTest } = show({ domain: null })
    for (const [label, value] of [['DNS name', 'corp.test'], ['Domain controllers', 'dc1.corp.test'], ['OU of the computers', 'OU=VDI,DC=corp,DC=test'], ['Service account', 'svc'], ['Password', 'x']]) type(label, value)
    test()
    await waitFor(() => expect(field('NetBIOS name').value).toBe('CORP'))
    // Another answer is still to be drawn: React then works the values out later.
    let answer!: (r: unknown) => void
    onTest.mockReturnValue(new Promise(r => { answer = r }))
    test()
    await act(async () => {
      answer({ ok: true, report: PASSED })
      await new Promise(r => { setTimeout(r) })
      type('DNS name', 'other.test')
    })
    expect(field('NetBIOS name').value).toBe('')
    type('NetBIOS name', 'MINE')
    type('DNS name', 'third.test')
    expect(field('NetBIOS name').value).toBe('MINE')
  })

  it('keeps the focus on the buttons at work, which answer one click', async () => {
    const { onSave, onTest } = show()
    const pending = () => { let answer!: (r: unknown) => void; return [new Promise(r => { answer = r }), (r: unknown) => act(async () => answer(r))] as const }
    const busy = (name: string) => {
      const button = screen.getByRole('button', { name }) as HTMLButtonElement
      return [button.disabled, button.getAttribute('aria-disabled')]
    }
    const [tested, endTest] = pending()
    onTest.mockReturnValue(tested as any)
    test()
    test()
    expect(onTest).toHaveBeenCalledTimes(1)
    expect(busy('Test')).toEqual([false, 'true'])
    await endTest({ ok: true, report: PASSED })
    expect(busy('Test')).toEqual([false, null])

    const [saved, endSave] = pending()
    onSave.mockReturnValue(saved as any)
    fireEvent.click(saveButton())
    fireEvent.click(saveButton())
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(busy('Save')).toEqual([false, 'true'])
    await endSave({ code: 'generic' })
    expect(busy('Save')).toEqual([false, null])
  })

  it('stays open until the answer to a save, so that a refusal is seen', async () => {
    const { onSave, onClose } = show()
    let answer!: (r: unknown) => void
    onSave.mockReturnValue(new Promise(r => { answer = r }))
    fireEvent.click(saveButton())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => answer({ code: 'not_found' }))
    expect(screen.getByRole('alert').textContent).toMatch(/deleted meanwhile/)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it.each(['save', 'test'])('no longer says to leave the password empty once the server asks for it, on a %s', async by => {
    const { onSave, onTest } = show()
    onSave.mockResolvedValue({ code: 'password_required' })
    onTest.mockResolvedValue({ ok: false, code: 'password_required' })
    expect(screen.queryByText(/Type it again/)).toBeNull()
    if (by === 'save') fireEvent.click(saveButton())
    else test()
    expect(await screen.findByText(/Type it again/)).toBeTruthy()
    expect(screen.queryByText(/Leave empty/)).toBeNull()
  })

  it.each([
    ['Domain controllers', 'dc2.corp.test\ndc1.corp.test'],
    ['CA certificate', '-----BEGIN CERTIFICATE-----'],
    ['Service account', 'other@corp.test'],
  ])('asks for the password again when %s changes, says why, and sends nothing without it', async (label, value) => {
    const { onSave, onTest } = show()
    type(label, value)
    expect(screen.getByText(/Type it again/)).toBeTruthy()
    fireEvent.click(saveButton())
    test()
    expect(onSave).not.toHaveBeenCalled()
    expect(onTest).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(field('Password'))
    expect(field('Password').getAttribute('aria-invalid')).toBe('true')
    type('Password', 'secret')
    fireEvent.click(saveButton())
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ bindPassword: 'secret' })))
  })

  it('does not ask for it when the OU changes, as the server does not', async () => {
    const { onSave } = show()
    type('OU of the computers', 'OU=Desktops,DC=corp,DC=test')
    fireEvent.click(saveButton())
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ computersOu: 'OU=Desktops,DC=corp,DC=test' }))
  })

  it('tests a saved domain with the password it has', async () => {
    const { onTest } = show()
    expect(screen.getByText('Creates a trial computer in the OU, then deletes it.')).toBeTruthy()
    test()
    await waitFor(() => expect(onTest).toHaveBeenCalledWith(expect.objectContaining({ id: 'dom1', bindPassword: '', netbiosName: 'CORP' })))
    await waitFor(() => expect(within(result()).getAllByRole('listitem')).toHaveLength(7))
    expect(result().textContent).toContain('The test passed')
    expect(result().textContent).toContain('dc1.corp.test')
    expect(result().textContent).not.toMatch(/up to an hour/)
  })

  it('shows each step up to the one that failed, with what to do and no code', async () => {
    const { onTest } = show()
    onTest.mockResolvedValue(failing('ou', 'ad_ou_not_found'))
    test()
    await waitFor(() => expect(result().textContent).toContain('The test failed'))
    const steps = within(result()).getAllByRole('listitem').map(li => li.textContent)
    expect(steps).toHaveLength(5)
    expect(steps[0]).toContain('A controller answers')
    expect(steps[4]).toContain('The service account does not find this OU')
    expect(result().textContent).not.toMatch(/ad_/)
  })

  it.each([
    ['connect', 'ad_unreachable', /port 636/],
    ['certificate', 'ad_certificate', /CA certificate/],
    ['create', 'ad_refused', /may not create a computer/],
    ['delete', 'ad_refused', /could not delete the trial computer/],
    ['ou', 'ad_unreachable', /stopped answering/],
    ['names', 'from_the_future', /The operation failed/],
  ])('says %s failing with %s in words', async (step, code, text) => {
    const { onTest } = show()
    onTest.mockResolvedValue(failing(step, code))
    test()
    await waitFor(() => expect(result().textContent).toMatch(text))
  })

  it('says, where a saved account is refused, how its wait ends', async () => {
    const { onTest } = show()
    onTest.mockResolvedValue(failing('sign_in', 'ad_bind_refused'))
    test()
    await waitFor(() => expect(result().textContent).toMatch(/ProxCenter waits up to an hour before it uses the service account again/))
    expect(result().textContent).toMatch(/no desktop joins the domain and nobody opens/)
    for (const [label, value] of [['Password', 'typed'], ['DNS name', 'other.test'], ['OU of the computers', 'OU=New,DC=corp,DC=test']]) {
      cleanup()
      const other = show()
      type(label, value)
      other.onTest.mockResolvedValue(failing('sign_in', 'ad_bind_refused'))
      test()
      await waitFor(() => expect(result().textContent).toMatch(/refuses the service account/))
      expect(result().textContent).not.toMatch(/an hour/)
    }
    cleanup()
    const fresh = show({ domain: null })
    for (const [label, value] of [['DNS name', 'corp.test'], ['Domain controllers', 'dc1.corp.test'], ['OU of the computers', 'OU=VDI,DC=corp,DC=test'], ['Service account', 'svc'], ['Password', 'x']]) type(label, value)
    fresh.onTest.mockResolvedValue(failing('sign_in', 'ad_bind_refused'))
    test()
    await waitFor(() => expect(result().textContent).toMatch(/refuses the service account/))
    expect(result().textContent).not.toMatch(/an hour/)
  })

  it.each([
    ['dc1.corp.test', ['Tested with dc1.corp.test.', 'Not tried: dc2.corp.test, dc3.corp.test.']],
    ['dc2.corp.test', ['Tested with dc2.corp.test.', 'Signing in to dc1.corp.test failed.', 'Not tried: dc3.corp.test.']],
    ['dc3.corp.test', ['Tested with dc3.corp.test.', 'Signing in to dc1.corp.test, dc2.corp.test failed.']],
  ])('says of the other controllers what became of them when %s answered', async (controller, sentences) => {
    const { onTest } = show({ domain: { ...DOMAIN, controllers: ['dc1.corp.test', 'dc2.corp.test', 'dc3.corp.test'] } })
    onTest.mockResolvedValue({ ok: true, report: { ...PASSED, controller } })
    test()
    expect((await screen.findByText(/^Tested with/)).textContent).toBe(sentences.join(' '))
  })

  it('names the domain as it calls itself, and the trial computer left behind', async () => {
    const { onTest } = show()
    onTest.mockResolvedValue(failing('names', 'ad_netbios_name_differs', { names: { dnsName: 'corp.test', netbiosName: 'CORP0' } }))
    test()
    await waitFor(() => expect(result().textContent).toContain('CORP0'))
    expect(field('NetBIOS name').value).toBe('CORP')
    onTest.mockResolvedValue(failing('delete', 'ad_refused', { leftover: 'PXC-TEST-A1B2C3' }))
    test()
    await waitFor(() => expect(result().textContent).toContain('PXC-TEST-A1B2C3'))
  })

  it('drops a result, and an answer still to come, once a tested field changes', async () => {
    const { onTest } = show()
    test()
    await waitFor(() => expect(result().textContent).toContain('The test passed'))
    type('DNS name', 'other.test')
    expect(result().textContent).toBe('')
    let answer!: (r: unknown) => void
    onTest.mockReturnValue(new Promise(r => { answer = r }))
    test()
    expect(result().textContent).toContain('Testing')
    type('DNS name', 'third.test')
    await act(async () => answer({ ok: true, report: PASSED }))
    expect(result().textContent).toBe('')
  })

  it.each([
    [{ code: 'name_taken' }, 'Name', /already has this name/],
    [{ code: 'password_required' }, 'Password', /has to be typed again/],
    [{ code: 'ou_outside_domain' }, 'OU of the computers', /not in the domain/],
    [{ code: 'invalid_input', fields: ['controllers'] }, 'Domain controllers', /have to be corrected/],
  ])('marks the field of the refusal %o', async (refusal, label, text) => {
    const { onSave, onClose } = show()
    onSave.mockResolvedValue(refusal)
    fireEvent.click(saveButton())
    expect((await screen.findByRole('alert')).textContent).toMatch(text)
    expect(field(label).getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(field(label))
    expect(onClose).not.toHaveBeenCalled()
    type(label, 'x')
    expect(field(label).getAttribute('aria-invalid')).toBe('false')
  })

  it('names the pools that hold the name, the OU or the loan', async () => {
    const { onSave } = show()
    onSave.mockResolvedValue({ code: 'domain_in_use', pools: ['sales', 'dev'] })
    type('DNS name', 'other.test')
    fireEvent.click(saveButton())
    expect((await screen.findByRole('alert')).textContent).toContain('sales, dev')
  })

  it('shows a refusal of the test beside its button', async () => {
    const { onTest } = show()
    onTest.mockResolvedValue({ ok: false, code: 'ou_outside_domain' })
    test()
    await waitFor(() => expect(result().textContent).toMatch(/not in the domain/))
    expect(field('OU of the computers').getAttribute('aria-invalid')).toBe('true')
  })

  it('says that the tenants could not be read, and keeps those it is lent to', async () => {
    const { onSave } = show({ tenants: [], tenantsMissing: 'error' })
    expect(screen.getByText('The list of tenants could not be read.')).toBeTruthy()
    expect((screen.getByRole('checkbox', { name: 'Acme' }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(saveButton())
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({}))
  })
})

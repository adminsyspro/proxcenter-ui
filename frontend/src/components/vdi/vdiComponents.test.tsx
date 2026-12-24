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
import type { VdiOverviewData, VdiPortalRow, VdiRealmRow } from './types'

const swr = vi.hoisted(() => ({ urls: [] as (string | null)[], answer: undefined as unknown, mutate: vi.fn() }))
vi.mock('@/hooks/useSWRFetch', () => ({
  useSWRFetch: (url: string | null) => { swr.urls.push(url); return { data: url ? swr.answer : undefined, error: undefined, mutate: swr.mutate } },
}))

afterEach(() => { cleanup(); vi.restoreAllMocks(); swr.urls.length = 0; swr.answer = undefined; swr.mutate.mockClear() })

const OPTIONS = {
  connections: [{ id: 'c1', name: 'PVE-PROD' }],
  vdcs: [],
  templates: [{ connectionId: 'c1', vdcId: null, vmid: 28600, node: 'pve1', name: 'win11-tpl', os: 'linux' as const }],
  vdiUsers: [{ id: 'alice', email: 'alice@x.test', displayName: 'Alice', realmName: 'corp', realmKind: 'ldap' as const }],
  realms: [{ id: 'r1', name: 'corp', kind: 'ldap' as const }, { id: 'r2', name: 'sso', kind: 'oidc' as const }],
  groupsByRealm: { r1: ['CN=VDI-Sales,OU=Groups'], r2: ['admins'] } as Record<string, string[]>,
}

/** Realms of two tenants, two of them with the same name. */
const REALMS: VdiRealmRow[] = [
  { id: 'r1', tenantId: 'default', tenantName: 'Provider', kind: 'ldap', name: 'corp', enabled: true, userCount: 42, portalCount: 1, createdAt: '' },
  { id: 'r2', tenantId: 'default', tenantName: 'Provider', kind: 'oidc', name: 'sso', enabled: true, userCount: 0, portalCount: 0, createdAt: '' },
  { id: 'r3', tenantId: 'msp', tenantName: 'MSP', kind: 'ldap', name: 'corp', enabled: true, userCount: 1, portalCount: 0, createdAt: '' },
]

const CHOICES = [{ id: 'r1', label: 'corp' }, { id: 'r2', label: 'sso' }]

const POOL = {
  id: 'p1', name: 'sales', connectionId: 'c1', vdcId: null, templateVmid: 28600, templateNode: 'pve1', namePattern: 'vdi-sales-{n}',
  minSize: 2, maxSize: 5, spareCount: 1, maxConcurrentPerNode: 2, targetNode: null, protocols: ['novnc', 'spice'], sshPort: 22, desktopNetworks: [] as string[], enabled: true,
  lastError: null, deletingAt: null, counts: { total: 3, ready: 1, assigned: 2, inUse: 1, provisioning: 0, error: 0, deleting: 0 },
}

describe('menu', () => {
  it('puts VDI administration in the menu behind its right and its licence feature, and no desktop page', () => {
    const flat = (items: any[]): any[] => items.flatMap(i => [i, ...flat(i.children ?? [])])
    const all = flat(menuData())
    expect(all.find(i => i.href === '/infrastructure/vdi')).toMatchObject({ permissions: ['vdi.manage'], requiredFeature: 'vdi' })
    expect(all.find(i => i.href === '/my-desktops')).toBeUndefined()
  })
})

describe('PoolsTable', () => {
  it('shows the counts, the location, the template and why a pool is stuck', () => {
    renderWithProviders(<PoolsTable pools={[{ ...POOL, lastError: 'template_missing' }]} options={OPTIONS} onEdit={vi.fn()} onDelete={vi.fn()} />)
    expect(screen.getByText('1 free · 2 assigned · 3/5')).toBeTruthy()
    expect(screen.getByText('PVE-PROD')).toBeTruthy()
    expect(screen.getByText('win11-tpl')).toBeTruthy()
    expect(screen.getByText('The template is gone or is no longer a template')).toBeTruthy()
  })

  it('says which SSH pools have no networks declared, whatever their state', () => {
    renderWithProviders(
      <PoolsTable
        pools={[
          { ...POOL, id: 'a', protocols: ['novnc', 'ssh'] },
          { ...POOL, id: 'b', protocols: ['ssh'], lastError: 'template_missing' },
          { ...POOL, id: 'c', protocols: ['ssh'], desktopNetworks: ['10.42.0.224/27'] },
          { ...POOL, id: 'd' },
        ]}
        options={OPTIONS} onEdit={vi.fn()} onDelete={vi.fn()}
      />,
    )
    const flagged = (id: string) => within(screen.getByTestId(`vdi-pool-${id}`)).queryByText('Networks to declare') !== null
    expect(['a', 'b', 'c', 'd'].map(flagged)).toEqual([true, true, false, false])
    expect(screen.getByText('The template is gone or is no longer a template')).toBeTruthy()
  })

  it('confirms a deletion in a dialog that says how many desktops go', async () => {
    const onDelete = vi.fn()
    renderWithProviders(<PoolsTable pools={[POOL]} options={OPTIONS} onEdit={vi.fn()} onDelete={onDelete} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/Its 3 desktops will be destroyed/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(onDelete).toHaveBeenCalledWith(POOL)
  })
})

describe('PoolDialog', () => {
  it('has no Minimum field and explains Maximum and Reserve', () => {
    renderWithProviders(<PoolDialog open options={OPTIONS} onClose={vi.fn()} onSubmit={vi.fn()} />)
    expect(screen.queryByLabelText('Minimum')).toBeNull()
    expect(screen.getByText('Create all desktops up front')).toBeTruthy()
    expect(screen.getByText('Number of desktops the pool will never exceed.')).toBeTruthy()
    expect(screen.getByText('Free desktops kept ready for the next users.')).toBeTruthy()
  })

  it('sends a minimum of 0 for a new pool with the switch off', async () => {
    const onSubmit = vi.fn(async (_body: unknown) => null)
    renderWithProviders(<PoolDialog open options={OPTIONS} onClose={vi.fn()} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    fireEvent.change(screen.getByLabelText('Maximum'), { target: { value: '5' } })
    fireEvent.change(screen.getByLabelText('Spare'), { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ minSize: 0, maxSize: 5, spareCount: 1 })
  })

  it('makes the minimum follow the maximum while the switch is on, and locks the reserve', async () => {
    const onSubmit = vi.fn(async (_body: unknown) => null)
    renderWithProviders(<PoolDialog open options={OPTIONS} onClose={vi.fn()} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    fireEvent.click(screen.getByLabelText('Create all desktops up front'))
    fireEvent.change(screen.getByLabelText('Maximum'), { target: { value: '8' } })
    expect((screen.getByLabelText('Spare') as HTMLInputElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ minSize: 8, maxSize: 8 })
  })

  it('shows the SSH port only when SSH is checked and submits it', async () => {
    const onSubmit = vi.fn(async (_body: unknown) => null)
    renderWithProviders(<PoolDialog open options={OPTIONS} onClose={vi.fn()} onSubmit={onSubmit} />)
    expect(screen.queryByLabelText('SSH port')).toBeNull()
    fireEvent.click(screen.getByLabelText('SSH'))
    const port = screen.getByLabelText('SSH port') as HTMLInputElement
    expect(port.value).toBe('22')
    fireEvent.change(port, { target: { value: '2222' } })
    fireEvent.change(screen.getByLabelText('Desktop networks'), { target: { value: '10.42.0.224/27' } })
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ protocols: ['novnc', 'spice', 'ssh'], sshPort: 2222 })
    fireEvent.click(screen.getByLabelText('SSH'))
    expect(screen.queryByLabelText('SSH port')).toBeNull()
  })

  it('says under the SSH port what the template must contain and that it must regenerate its host keys', () => {
    renderWithProviders(<PoolDialog open options={OPTIONS} onClose={vi.fn()} onSubmit={vi.fn()} />)
    const help = 'The template must contain the QEMU guest agent and cloud-init. It must regenerate its SSH host keys on first boot, otherwise every desktop of the pool shares the same one. Changing the cloud-init settings of an existing desktop changes its SSH key: the desktop must then be rebuilt.'
    expect(screen.queryByText(help)).toBeNull()
    fireEvent.click(screen.getByLabelText('SSH'))
    expect(screen.getByText(help)).toBeTruthy()
  })

  it('sends no SSH port when SSH is unchecked, even after the field was cleared', async () => {
    const onSubmit = vi.fn(async (_body: unknown) => null)
    renderWithProviders(<PoolDialog open options={OPTIONS} onClose={vi.fn()} onSubmit={onSubmit} />)
    fireEvent.click(screen.getByLabelText('SSH'))
    fireEvent.change(screen.getByLabelText('SSH port'), { target: { value: '' } })
    fireEvent.click(screen.getByLabelText('SSH'))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ protocols: ['novnc', 'spice'] })
    expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('sshPort')
  })

  it('sends no SSH port when an existing pool without SSH is saved', async () => {
    const onSubmit = vi.fn(async (_body: unknown) => null)
    renderWithProviders(<PoolDialog open pool={POOL} options={OPTIONS} onClose={vi.fn()} onSubmit={onSubmit} />)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('sshPort')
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

  it('sends the pool with its template node and protocols', async () => {
    const onSubmit = vi.fn(async (_body: unknown) => null)
    renderWithProviders(<PoolDialog open options={OPTIONS} onClose={vi.fn()} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ name: 'sales', connectionId: 'c1', templateVmid: 28600, templateNode: 'pve1', protocols: ['novnc', 'spice'], minSize: 0, maxSize: 5, spareCount: 1, maxConcurrentPerNode: 2 })
  })

  it('starts on the first cluster that has a template', async () => {
    const onSubmit = vi.fn(async (_body: unknown) => null)
    const options = { ...OPTIONS, connections: [{ id: 'c0', name: 'PVE-DR' }, ...OPTIONS.connections] }
    renderWithProviders(<PoolDialog open options={options} onClose={vi.fn()} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ connectionId: 'c1', templateVmid: 28600 })
  })

  it('shows the error the server answered', async () => {
    renderWithProviders(<PoolDialog open options={OPTIONS} onClose={vi.fn()} onSubmit={vi.fn(async () => 'name_taken')} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('A pool already has this name')).toBeTruthy()
  })
})

describe('PoolDialog desktop networks', () => {
  const field = () => screen.queryByLabelText('Desktop networks') as HTMLTextAreaElement | null
  const save = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
  const ssh = () => screen.getByRole('checkbox', { name: 'SSH' }) as HTMLInputElement
  const VDCS = {
    ...OPTIONS,
    connections: [],
    vdcs: [
      { id: 'v1', name: 'vDC 1', connectionId: 'c1', networks: ['10.7.0.0/24', '10.8.0.0/24'] },
      { id: 'v2', name: 'vDC 2', connectionId: 'c1', networks: ['10.9.0.0/24'] },
    ],
    templates: [
      { ...OPTIONS.templates[0], vdcId: 'v1' },
      { ...OPTIONS.templates[0], vdcId: 'v2', vmid: 28700 },
    ],
  }

  it('shows the field only with SSH, blocks saving while it is empty, and sends one network per line', async () => {
    const onSubmit = vi.fn(async (_body: unknown) => null)
    renderWithProviders(<PoolDialog open options={OPTIONS} onClose={vi.fn()} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    expect(field()).toBeNull()
    expect(save().disabled).toBe(false)
    fireEvent.click(ssh())
    expect(field()!.value).toBe('')
    expect(screen.getByText('CIDR, one per line. The portal only connects to desktops whose address is in these networks.')).toBeTruthy()
    expect(save().disabled).toBe(true)
    fireEvent.change(field()!, { target: { value: ' 10.42.0.224/27\n\n2001:db8:1::/64, 10.43.0.0/24\n' } })
    fireEvent.click(save())
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ desktopNetworks: ['10.42.0.224/27', '2001:db8:1::/64', '10.43.0.0/24'] })
  })

  it('sends no networks without SSH', async () => {
    const onSubmit = vi.fn(async (_body: unknown) => null)
    renderWithProviders(<PoolDialog open pool={{ ...POOL, desktopNetworks: ['10.42.0.224/27'] }} options={OPTIONS} onClose={vi.fn()} onSubmit={onSubmit} />)
    fireEvent.click(save())
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('desktopNetworks')
  })

  it('starts from the networks of the chosen vDC', () => {
    renderWithProviders(<PoolDialog open options={VDCS} onClose={vi.fn()} onSubmit={vi.fn()} />)
    fireEvent.click(ssh())
    expect(field()!.value).toBe('10.7.0.0/24\n10.8.0.0/24')
    fireEvent.change(field()!, { target: { value: '10.7.0.0/25' } })
    fireEvent.mouseDown(screen.getByLabelText('vDC'))
    fireEvent.click(screen.getByRole('option', { name: 'vDC 2' }))
    expect(field()!.value).toBe('10.9.0.0/24')
  })

  it('says that a network with a subnet is needed when the vDC has none', () => {
    const none = { ...VDCS, vdcs: [VDCS.vdcs[0], { ...VDCS.vdcs[1], networks: [] }] }
    const needed = 'This vDC has no network with a subnet. Create one first: the desktops must be in it.'
    renderWithProviders(<PoolDialog open options={none} onClose={vi.fn()} onSubmit={vi.fn()} />)
    fireEvent.click(ssh())
    expect(screen.queryByText(needed)).toBeNull()
    fireEvent.mouseDown(screen.getByLabelText('vDC'))
    fireEvent.click(screen.getByRole('option', { name: 'vDC 2' }))
    expect(field()!.value).toBe('')
    expect(screen.getByText(needed)).toBeTruthy()
  })

  it('shows the stored networks of a pool, and proposes those of its vDC when it has none', () => {
    const pool = { ...POOL, vdcId: 'v1', protocols: ['ssh'] }
    const { unmount } = renderWithProviders(<PoolDialog open pool={{ ...pool, desktopNetworks: ['10.7.0.0/26'] }} options={VDCS} onClose={vi.fn()} onSubmit={vi.fn()} />)
    expect(field()!.value).toBe('10.7.0.0/26')
    unmount()
    renderWithProviders(<PoolDialog open pool={pool} options={VDCS} onClose={vi.fn()} onSubmit={vi.fn()} />)
    expect(field()!.value).toBe('10.7.0.0/24\n10.8.0.0/24')
  })

  it('disables SSH for a Windows template and says why', () => {
    const windows = { ...OPTIONS, templates: [{ ...OPTIONS.templates[0], os: 'windows' as const }] }
    renderWithProviders(<PoolDialog open options={windows} onClose={vi.fn()} onSubmit={vi.fn()} />)
    expect(ssh().disabled).toBe(true)
    expect(screen.getByText('SSH is not available with a Windows template')).toBeTruthy()
  })

  it('refuses more than 16 networks and says so in the field', () => {
    const list = (n: number) => Array.from({ length: n }, (_, i) => `10.42.${i}.0/24`).join('\n')
    renderWithProviders(<PoolDialog open options={OPTIONS} onClose={vi.fn()} onSubmit={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'sales' } })
    fireEvent.click(ssh())
    fireEvent.change(field()!, { target: { value: list(17) } })
    expect(screen.getByText('At most 16 networks per pool')).toBeTruthy()
    expect(field()!.getAttribute('aria-invalid')).toBe('true')
    expect(save().disabled).toBe(true)
    fireEvent.change(field()!, { target: { value: list(16) } })
    expect(screen.queryByText('At most 16 networks per pool')).toBeNull()
    expect(save().disabled).toBe(false)
  })

  describe('of an old SSH pool without networks', () => {
    const OLD = { ...POOL, protocols: ['novnc', 'ssh'] }
    const open = (pool: typeof POOL, options: React.ComponentProps<typeof PoolDialog>['options'] = OPTIONS) => {
      const onSubmit = vi.fn(async (_body: unknown) => null)
      renderWithProviders(<PoolDialog open pool={pool} options={options} onClose={vi.fn()} onSubmit={onSubmit} />)
      return onSubmit
    }

    it('still saves the rest, without protocols nor networks, while the field says they are missing', async () => {
      const onSubmit = open(OLD)
      expect(field()!.getAttribute('aria-invalid')).toBe('true')
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'renamed' } })
      fireEvent.click(screen.getByRole('switch', { name: 'Active' }))
      fireEvent.click(save())
      await waitFor(() => expect(onSubmit).toHaveBeenCalled())
      const body = onSubmit.mock.calls[0][0]
      expect(body).toMatchObject({ name: 'renamed', enabled: false })
      expect(body).not.toHaveProperty('protocols')
      expect(body).not.toHaveProperty('desktopNetworks')
    })

    it('needs networks as soon as its protocols change, and takes SSH away without any', async () => {
      const onSubmit = open(OLD)
      fireEvent.click(screen.getByRole('checkbox', { name: 'SPICE' }))
      expect(save().disabled).toBe(true)
      fireEvent.click(screen.getByRole('checkbox', { name: 'SPICE' }))
      expect(save().disabled).toBe(false)
      fireEvent.click(ssh())
      fireEvent.click(save())
      await waitFor(() => expect(onSubmit).toHaveBeenCalled())
      expect(onSubmit.mock.calls[0][0]).toMatchObject({ protocols: ['novnc'] })
      expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('desktopNetworks')
    })

    it('sends the networks proposed from its vDC, as shown', async () => {
      const onSubmit = open({ ...OLD, vdcId: 'v1' } as unknown as typeof POOL, VDCS)
      fireEvent.click(save())
      await waitFor(() => expect(onSubmit).toHaveBeenCalled())
      expect(onSubmit.mock.calls[0][0]).toMatchObject({ desktopNetworks: ['10.7.0.0/24', '10.8.0.0/24'] })
      expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('protocols')
    })
  })

  it('still needs networks when SSH is newly ticked on a pool, or when its networks are emptied', () => {
    const { unmount } = renderWithProviders(<PoolDialog open pool={POOL} options={OPTIONS} onClose={vi.fn()} onSubmit={vi.fn()} />)
    fireEvent.click(ssh())
    expect(save().disabled).toBe(true)
    unmount()
    renderWithProviders(<PoolDialog open pool={{ ...POOL, protocols: ['ssh'], desktopNetworks: ['10.42.0.224/27'] }} options={OPTIONS} onClose={vi.fn()} onSubmit={vi.fn()} />)
    fireEvent.change(field()!, { target: { value: '' } })
    expect(save().disabled).toBe(true)
  })

  it('lets SSH be unticked, and no change to it saved before, when the template of a pool turns out to be Windows', () => {
    const windows = { ...OPTIONS, templates: [{ ...OPTIONS.templates[0], os: 'windows' as const }] }
    renderWithProviders(<PoolDialog open pool={{ ...POOL, protocols: ['novnc', 'ssh'], desktopNetworks: ['10.42.0.224/27'] }} options={windows} onClose={vi.fn()} onSubmit={vi.fn()} />)
    expect(save().disabled).toBe(false)
    fireEvent.change(field()!, { target: { value: '10.43.0.0/24' } })
    expect(save().disabled).toBe(true)
    fireEvent.click(ssh())
    expect(save().disabled).toBe(false)
    expect(ssh().disabled).toBe(true)
  })

  it('leaves SSH available when the system of the template is unknown', () => {
    renderWithProviders(<PoolDialog open options={{ ...OPTIONS, templates: [{ ...OPTIONS.templates[0], os: 'other' as const }] }} onClose={vi.fn()} onSubmit={vi.fn()} />)
    expect(ssh().disabled).toBe(false)
    expect(screen.queryByText('SSH is not available with a Windows template')).toBeNull()
  })

  it('words the refusals of the server', async () => {
    renderWithProviders(<PoolDialog open pool={{ ...POOL, protocols: ['ssh'], desktopNetworks: ['10.0.0.0/8'] }} options={OPTIONS} onClose={vi.fn()} onSubmit={vi.fn(async () => 'network_too_wide')} />)
    fireEvent.click(save())
    expect(await screen.findByText('A network is too wide: /16 at most in IPv4, /48 in IPv6')).toBeTruthy()
  })
})

describe('PoolDialog SPICE readiness checklist', () => {
  const withDisplay = (display: { vga: string | null; audio0: string | null } | null) => ({
    ...OPTIONS, templates: [{ ...OPTIONS.templates[0], display }],
  })
  const QXL_OK = { vga: 'qxl,memory=64', audio0: 'device=ich9-intel-hda,driver=spice' }
  const render = (display: { vga: string | null; audio0: string | null } | null) =>
    renderWithProviders(<PoolDialog open options={withDisplay(display)} onClose={vi.fn()} onSubmit={vi.fn()} />)
  const expanded = () => screen.getByRole('button', { name: /Template preparation for SPICE/ }).getAttribute('aria-expanded')

  it('shows nothing once SPICE is unticked', () => {
    render({ ...QXL_OK, audio0: null })
    expect(screen.getByText('Template preparation for SPICE')).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox', { name: 'SPICE' }))
    expect(screen.queryByText('Template preparation for SPICE')).toBeNull()
  })

  it('says the template is ready, folded, when everything is in place', () => {
    render(QXL_OK)
    expect(screen.getByText('Template ready')).toBeTruthy()
    expect(expanded()).toBe('false')
  })

  it('counts what to fix, unfolds, and gives each configuration with a copy button', () => {
    render({ vga: 'qxl', audio0: null })
    expect(screen.getByText('2 items to fix')).toBeTruthy()
    expect(expanded()).toBe('true')
    expect(screen.getByText('vga: qxl,memory=64')).toBeTruthy()
    expect(screen.getByText('audio0: device=ich9-intel-hda,driver=spice')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'Copy the configuration' })).toHaveLength(2)
    expect(screen.getByText('for high-resolution mode')).toBeTruthy()
    expect(screen.getByText('without it, the desktop has no sound')).toBeTruthy()
    expect(screen.getByText('spice-guest-tools (Windows) / spice-vdagent (Linux)')).toBeTruthy()
  })

  it('flags a std or missing display with vga: qxl', () => {
    const { unmount } = render({ ...QXL_OK, vga: 'std' })
    expect(screen.getByText('vga: qxl,memory=64')).toBeTruthy()
    unmount()
    render({ ...QXL_OK, vga: null })
    expect(screen.getByText('vga: qxl,memory=64')).toBeTruthy()
  })

  it('counts a display that is not QXL once, with one line to paste and no separate memory row', () => {
    render({ vga: 'std', audio0: 'device=ich9-intel-hda,driver=spice' })
    expect(screen.getByText('1 item to fix')).toBeTruthy()
    expect(screen.getByText('QXL display with 64 MiB of video memory')).toBeTruthy()
    expect(screen.queryByText('64 MiB video memory')).toBeNull()
    expect(screen.getAllByText(/^vga:/)).toHaveLength(1)
  })

  it('does not give a virtio-gpu display a green QXL check', () => {
    render({ ...QXL_OK, vga: 'virtio' })
    expect(screen.getByText('1 item to fix')).toBeTruthy()
    expect(screen.queryByText('Template ready')).toBeNull()
    expect(screen.getByText('vga: qxl,memory=64')).toBeTruthy()
  })

  it('copies exactly the configuration line', async () => {
    const writeText = vi.fn(async (_t: string) => {})
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    try {
      render({ vga: 'std', audio0: 'device=ich9-intel-hda,driver=spice' })
      fireEvent.click(screen.getByRole('button', { name: 'Copy the configuration' }))
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('vga: qxl,memory=64'))
      expect(writeText).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('marks the three checks as not checked when the template could not be read, and says nothing is to fix', () => {
    render(null)
    expect(screen.getAllByText('Not checked')).toHaveLength(4) // three rows and the header chip
    expect(screen.queryByText(/to fix/)).toBeNull()
    expect(screen.getByText('spice-guest-tools (Windows) / spice-vdagent (Linux)')).toBeTruthy()
  })

  it('no longer shows the old boxes and grey lines', () => {
    render({ vga: 'std', audio0: null })
    for (const old of [/SPICE needs a QXL display/, /The desktop will have no sound/, /Install the SPICE agent/, /On Windows, check that the SPICE VDAgent/]) {
      expect(screen.queryByText(old)).toBeNull()
    }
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
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ name: 'hq', publicKey: 'AAAA', allowedCidrs: ['10.0.0.0/24', '192.168.1.5'], realmIds: ['r2'] }))
  })

  it('pairs without realm, saying that nobody can sign in through this portal yet', async () => {
    const onSubmit = vi.fn(async (_b: unknown) => ({ ok: false as const, code: 'realm_not_found' }))
    renderWithProviders(<PortalDialog open realmsMissing={null} realms={[]} broker={null} onClose={vi.fn()} onSubmit={onSubmit} />)
    expect(screen.getByRole('group', { name: 'Realms served', description: 'No realm: nobody can sign in through this portal yet.' })).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'hq' } })
    fireEvent.change(screen.getByLabelText('Ed25519 public key'), { target: { value: 'KEY' } })
    fireEvent.change(screen.getByLabelText('Allowed sources'), { target: { value: '10.0.0.0/24' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ name: 'hq', publicKey: 'KEY', allowedCidrs: ['10.0.0.0/24'], realmIds: [] }))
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
    expect(text.getAttribute('title')).toBe('10.0.0.0/8, ::/0')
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
    await waitFor(() => expect(onPair).toHaveBeenCalledWith({ name: 'new', publicKey: 'KEY', allowedCidrs: ['10.0.0.0/24'], realmIds: ['r3'] }))
    expect(await within(dialog).findByText('Portal paired')).toBeTruthy()
    expect(within(dialog).getByTestId('vdi-paired-yaml').textContent).toContain(`url: "https://${window.location.hostname}:11443"`)
    expect(within(dialog).getByTestId('vdi-paired-yaml').textContent).toContain('portal_id: "p-new"')
  })
})

describe('RealmsList', () => {
  const realms = [
    { id: 'r1', tenantId: 'default', kind: 'ldap' as const, name: 'corp', enabled: true, userCount: 42, portalCount: 2, portals: [{ id: 'pa', name: 'hq' }, { id: 'pb', name: 'lab' }], createdAt: '' },
    { id: 'r2', tenantId: 'default', kind: 'oidc' as const, name: 'sso', enabled: false, userCount: 0, portalCount: 0, portals: [], createdAt: '' },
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
    expect(p.onCreate).toHaveBeenCalledWith({ name: 'corp-sso', kind: 'oidc', enabled: true })
    fireEvent.click(within(dialog).getByRole('switch', { name: 'Enabled' }))
    fireEvent.click(save)
    await waitFor(() => expect(p.onCreate).toHaveBeenLastCalledWith({ name: 'corp-sso', kind: 'oidc', enabled: false }))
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
    await waitFor(() => expect(p.onUpdate).toHaveBeenCalledWith(realms[0], { name: 'corp-ad', enabled: false }))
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
    { id: 'd1', poolId: 'p1', vmid: 121, node: 'pve1', name: 'vdi-sales-1', state: 'ready', power: 'stopped', assignedVdiUserId: null, assignedVdiUser: null, lastSessionEndAt: null, error: null, createdAt: '' },
    { id: 'd2', poolId: 'p1', vmid: 122, node: 'pve1', name: 'vdi-sales-2', state: 'error', power: 'unknown', assignedVdiUserId: null, assignedVdiUser: null, lastSessionEndAt: null, error: 'vm_missing', createdAt: '' },
  ]

  it('lists each desktop on one line with its state and why it failed', () => {
    renderWithProviders(<DesktopsTable desktops={desktops} vdiUsers={OPTIONS.vdiUsers} onAction={vi.fn()} />)
    expect(screen.getByText('vdi-sales-1')).toBeTruthy()
    expect(screen.getByText('#121')).toBeTruthy()
    expect(screen.getByText('Free')).toBeTruthy()
    expect(screen.getByText('The VM is gone from Proxmox')).toBeTruthy()
  })

  it('assigns a free desktop to a chosen user', async () => {
    const onAction = vi.fn()
    renderWithProviders(<DesktopsTable desktops={desktops} vdiUsers={OPTIONS.vdiUsers} onAction={onAction} />)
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

  it('says a desktop being created has its SSH key read, while a step is set', () => {
    const d = { ...desktops[0], state: 'provisioning', hostKeyStep: 'boot' }
    renderWithProviders(<DesktopsTable desktops={[d, { ...d, id: 'd8', hostKeyStep: null }, { ...d, id: 'd9', state: 'deleting' }]} vdiUsers={OPTIONS.vdiUsers} onAction={vi.fn()} />)
    expect(screen.getByTestId('vdi-desktop-d1-state').textContent).toBe('Reading the SSH key')
    expect(screen.getByTestId('vdi-desktop-d8-state').textContent).toBe('Provisioning')
    expect(screen.getByTestId('vdi-desktop-d9-state').textContent).toBe('Deleting')
  })

  it('offers to rebuild or delete a desktop that waits for its first boot, not one whose key is being read', () => {
    const onAction = vi.fn()
    const row = (id: string, hostKeyStep: string | null) => ({ ...desktops[0], id, state: 'provisioning', hostKeyStep })
    renderWithProviders(<DesktopsTable desktops={[row('b', 'boot'), row('r', 'read'), row('s', 'stop'), row('n', null)]} vdiUsers={OPTIONS.vdiUsers} onAction={onAction} />)
    const boot = within(screen.getByTestId('vdi-desktop-b'))
    expect(boot.getByRole('button', { name: 'Delete' })).toBeTruthy()
    fireEvent.click(boot.getByRole('button', { name: 'Rebuild' }))
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }), 'retry')
    for (const id of ['r', 's', 'n']) expect(within(screen.getByTestId(`vdi-desktop-${id}`)).queryAllByRole('button')).toEqual([])
  })

  it('names each host key error, readable in full on the row', () => {
    for (const code of ['boot_failed', 'timeout', 'cloud_init', 'no_cloud_init', 'missing', 'shared', 'stop_timeout']) {
      renderWithProviders(<DesktopsTable desktops={[{ ...desktops[1], error: `host_key_${code}` }]} vdiUsers={OPTIONS.vdiUsers} onAction={vi.fn()} />)
      const text = screen.getByTestId('vdi-desktop-d2-state').textContent as string
      expect(text).not.toContain('host_key')
      expect(screen.getByLabelText(text)).toBeTruthy()
      cleanup()
    }
  })

  it('shows where each SSH key comes from, and no such column without any key', () => {
    const { unmount } = renderWithProviders(<DesktopsTable desktops={desktops} vdiUsers={OPTIONS.vdiUsers} onAction={vi.fn()} />)
    expect(screen.queryByRole('columnheader', { name: 'SSH key' })).toBeNull()
    unmount()
    renderWithProviders(<DesktopsTable desktops={[{ ...desktops[0], sshHostKeySource: 'provisioning' }, { ...desktops[0], id: 'd8', sshHostKeySource: 'first_use' }, desktops[1]]} vdiUsers={OPTIONS.vdiUsers} onAction={vi.fn()} />)
    expect(screen.getByRole('columnheader', { name: 'SSH key' })).toBeTruthy()
    expect(screen.getByTestId('vdi-desktop-d1-host-key').textContent).toBe('Read at creation')
    expect(screen.getByTestId('vdi-desktop-d8-host-key').textContent).toBe('First connection')
    expect(screen.getByTestId('vdi-desktop-d2-host-key').textContent).toBe('-')
  })

  it('has an icon for each state', () => {
    const states = { provisioning: 'ri-loader-4-line', ready: 'ri-checkbox-circle-line', assigned: 'ri-user-line', in_use: 'ri-play-circle-line', deleting: 'ri-delete-bin-line', error: 'ri-error-warning-line' }
    renderWithProviders(<DesktopsTable desktops={Object.keys(states).map(s => ({ ...desktops[0], id: `s-${s}`, state: s }))} vdiUsers={OPTIONS.vdiUsers} onAction={vi.fn()} />)
    for (const [s, icon] of Object.entries(states)) {
      expect(screen.getByTestId(`vdi-desktop-s-${s}-state`).querySelector(`i.${icon}`)).toBeTruthy()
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
  const props = { poolName: 'sales', vdiUsers: OPTIONS.vdiUsers, realms: OPTIONS.realms, groupsByRealm: OPTIONS.groupsByRealm, onRemove: vi.fn() }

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
  const props = { poolName: 'sales', vdiUsers: OPTIONS.vdiUsers, realms: OPTIONS.realms, groupsByRealm: OPTIONS.groupsByRealm, onRemove: vi.fn(), entitlements: [], onAdd: vi.fn() }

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
    renderWithProviders(<EntitlementsList poolName='sales' entitlements={[]} vdiUsers={OPTIONS.vdiUsers} realms={OPTIONS.realms} groupsByRealm={{}} onAdd={onAdd} onRemove={vi.fn()} />)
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
    expect(screen.getByText('Lost')).toBeTruthy()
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

  it('opens the session of a clicked row', () => {
    const onOpen = vi.fn()
    renderWithProviders(<SessionsTable sessions={[ROW]} total={1} page={1} pageSize={20} onPage={vi.fn()} onPageSize={vi.fn()} onOpen={onOpen} />)
    fireEvent.click(screen.getByTestId('vdi-session-s1'))
    expect(onOpen).toHaveBeenCalledWith('s1')
  })

  it('gives the user column room so the one-line user is not cut at 1600 px, like the Desktops tab', () => {
    renderWithProviders(<SessionsTable sessions={[ROW]} total={1} page={1} pageSize={20} onPage={vi.fn()} onPageSize={vi.fn()} />)
    const head = screen.getByText('User').closest('th') as HTMLElement
    expect(getComputedStyle(head).minWidth).toBe('300px')
    const line = within(screen.getByTestId('vdi-session-s1')).getByText('alice.long.name@corp.example.test (OIDC) · Keycloak banc')
    expect(getComputedStyle(line).textOverflow).toBe('ellipsis')
    const narrow = ['Pool', 'Protocol', 'Client', 'Duration'].map(l => getComputedStyle(screen.getByText(l).closest('th') as HTMLElement).width)
    expect(narrow.reduce((a, w) => a + parseFloat(w), 0)).toBeLessThanOrEqual(40)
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
    expect(d.getByText('alice@x.test (OIDC) · corp')).toBeTruthy()
    expect(d.getByText('vdi-sales-1 · #121 · pve1 · sales')).toBeTruthy()
    expect(d.getByText('SPICE · hq v1.2.0 · 10.8.0.7')).toBeTruthy()
    expect(d.getByText('Chrome 131 on Windows')).toBeTruthy()
    expect(d.getByText('Session opened')).toBeTruthy()
    expect(d.getByRole('button', { name: 'Disconnect' })).toBeTruthy()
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
  sessions24h: HOURS, peakSessions24h: 4, usersByKind: { ldap: 8, oidc: 4 },
  nodes: [{ connectionId: 'c1', node: 'pve1', cpuUsed: 2, cpuTotal: 8, memUsed: 2147483648, memTotal: 8589934592, desktops: 4, running: 2, nodeCpuTotal: 16, nodeMemTotal: 34359738368 }],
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
    renderWithProviders(<VdiOverview overview={OVERVIEW} />)
    const desktops = screen.getByTestId('vdi-tile-desktops').textContent!
    expect(desktops).toContain('6')
    expect(desktops).toContain('3 free')
    expect(screen.getByTestId('vdi-tile-sessions').textContent).toContain('4')
    expect(screen.getByTestId('vdi-tile-sessions').textContent).toContain('peak 4 in 24 h')
    expect(screen.getByTestId('vdi-tile-users').textContent).toContain('12')
    expect(screen.getByTestId('vdi-tile-users').textContent).toContain('8 LDAP')
    expect(screen.getByTestId('vdi-tile-users').textContent).toContain('4 OIDC')
    expect(screen.getByTestId('vdi-tile-alerts').textContent).toContain('0')
    expect(screen.getByText('No alert')).toBeTruthy()
  })

  it('navigates from the tiles and from a pool row', () => {
    const onNavigate = vi.fn()
    renderWithProviders(<VdiOverview overview={OVERVIEW} onNavigate={onNavigate} />)
    fireEvent.click(screen.getByTestId('vdi-tile-desktops'))
    expect(onNavigate).toHaveBeenLastCalledWith('desktops')
    fireEvent.click(screen.getByTestId('vdi-tile-sessions'))
    expect(onNavigate).toHaveBeenLastCalledWith('sessions')
    fireEvent.click(screen.getByTestId('vdi-tile-users'))
    expect(onNavigate).toHaveBeenLastCalledWith('realms')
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

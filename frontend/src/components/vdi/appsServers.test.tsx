/**
 * roadmap#285: what the administrator sees of a pool of applications. Its desktops
 * are servers that several people share: never given to a user, and never destroyed
 * under somebody without a word.
 */
import { act, cleanup } from '@testing-library/react'
import { createTranslator } from 'next-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import { poolCreateSchema, poolPatchSchema } from '@/lib/vdi/api'
import { dnsName } from '@/lib/vdi/broker/schemas'
import { SERVER_SETTING_NAMES } from '@/lib/vdi/windowsScripts'
import fr from '@/messages/fr.json'

import { appsSettingsValid, NEW_APPS } from './AppsPoolFields'
import PoolDialog from './PoolDialog'
import PoolsTable from './PoolsTable'
import ServersTable from './ServersTable'
import type { VdiDesktopRow, VdiOverviewData, VdiPoolRow } from './types'
import VdiOverview from './VdiOverview'

vi.mock('@/hooks/useSWRFetch', () => ({ useSWRFetch: () => ({ data: undefined, error: undefined, mutate: vi.fn() }) }))

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers() })

const WIN = { connectionId: 'c1', vdcId: null, vmid: 28800, node: 'pve1', name: 'win2025-tpl', os: { type: 'windows' as const, name: 'Windows' } }
const LINUX = { ...WIN, vmid: 28700, name: 'deb-tpl', os: { type: 'linux' as const, name: 'Linux' } }
const DOMAINS = [{ id: 'dom1', name: 'Head office' }, { id: 'dom2', name: 'Factory' }]
const OPTIONS = {
  connections: [{ id: 'c1', name: 'PVE-PROD' }], vdcs: [], templates: [LINUX, WIN], vdiUsers: [], realms: [], groupsByRealm: {},
  allowedNetworks: ['10.1.0.0/24'], domains: DOMAINS,
}
const COUNTS = { total: 3, ready: 2, assigned: 0, inUse: 0, provisioning: 1, prepared: 2, error: 0, deleting: 0 }
const APPS: VdiPoolRow = {
  id: 'pa', name: 'office', type: 'apps', connectionId: 'c1', vdcId: null, templateVmid: 28800, templateNode: 'pve1', namePattern: 'srv-{n}',
  minSize: 3, maxSize: 3, spareCount: 0, sessionsPerServer: 10, licenseServer: null, maxConcurrentPerNode: 2, targetNode: null, protocols: ['rdp'],
  desktopNetworks: ['10.1.0.0/24'], domainId: 'dom1', enabled: true, lastError: null, deletingAt: null, counts: COUNTS, servers: { extra: 0, maintenance: 0 },
}
const ALICE = { id: 2, sid: 'S-1-5-21-1-2-3-1104', account: 'VDILAB\\alice', connected: true }
const BOB = { id: 3, sid: 'S-1-5-21-1-2-3-1105', account: 'VDILAB\\bob', connected: false }
const INFO = { sessions: [ALICE, BOB], trialDays: 100 as number | null, roleInService: true, overridden: [] as string[], welcomeMessage: false }
const row = (over: Partial<VdiDesktopRow> = {}, info: Partial<typeof INFO> | null = {}, server: Record<string, unknown> = {}): VdiDesktopRow => ({
  id: 's1', poolId: 'pa', vmid: 131, node: 'pve1', name: 'srv-1', state: 'ready', power: 'running', cpu: 0.25, maxcpu: 4, mem: 2 * 1024 ** 3, maxmem: 8 * 1024 ** 3,
  assignedVdiUserId: null, assignedVdiUser: null, lastSessionEndAt: null, error: null, createdAt: '', prepStep: null, rdpReady: true,
  server: { maintenance: false, seenAt: new Date().toISOString(), changedAt: new Date().toISOString(), info: info && { ...INFO, ...info }, ...server },
  ...over,
})
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString()
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const noButton = (name: string | RegExp) => expect(screen.queryByRole('button', { name })).toBeNull()

describe('PoolDialog, the type of a pool', () => {
  const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
  const save = () => button('Save') as HTMLButtonElement
  const open = (props: Partial<React.ComponentProps<typeof PoolDialog>> = {}) => {
    const onSubmit = vi.fn(async (_body: unknown): Promise<string | null> => null)
    renderWithProviders(<PoolDialog open options={OPTIONS} onClose={vi.fn()} onSubmit={onSubmit} {...props} />)
    return onSubmit
  }
  const apps = (props: Partial<React.ComponentProps<typeof PoolDialog>> = {}) => {
    const onSubmit = open(props)
    fireEvent.click(button('Applications'))
    return onSubmit
  }
  const sent = async (onSubmit: ReturnType<typeof open>) => {
    fireEvent.click(save())
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    return onSubmit.mock.calls[0][0]
  }
  const pick = (field: string, name: string | RegExp) => {
    fireEvent.mouseDown(screen.getByRole('combobox', { name: field }))
    fireEvent.click(screen.getByRole('option', { name }))
  }

  it('is asked first, and is Desktops to begin with', () => {
    open()
    const choice = screen.getByRole('group', { name: 'Type' })
    expect(within(choice).getAllByRole('button').map(b => [b.textContent, b.getAttribute('aria-pressed')])).toEqual([['Desktops', 'true'], ['Applications', 'false']])
    expect(choice.compareDocumentPosition(screen.getByLabelText('Name')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // A click on the chosen one leaves it chosen.
    fireEvent.click(button('Desktops'))
    expect(button('Desktops').getAttribute('aria-pressed')).toBe('true')
  })

  it('sends a pool of applications with its own fields, and none of a pool of desktops', async () => {
    const onSubmit = apps()
    type('Name', ' office ')
    type('Server names', 'srv-{n}')
    type('Number of servers', '2')
    type('Sessions per server', '15')
    type('Microsoft RDS licence server (optional)', ' lic.corp.test ')
    pick('Domain', 'Factory')
    const body = await sent(onSubmit)
    expect(body).toStrictEqual({
      type: 'apps', name: 'office', connectionId: 'c1', vdcId: null, templateVmid: 28800, templateNode: 'pve1', namePattern: 'srv-{n}',
      serverCount: 2, sessionsPerServer: 15, licenseServer: 'lic.corp.test', domainId: 'dom2', maxConcurrentPerNode: 2, desktopNetworks: ['10.1.0.0/24'], enabled: true,
      idleMinutes: null, signOutMinutes: 120, appsSignOutMinutes: 1,
      clipboardToDesktop: true, clipboardFromDesktop: false, filesToDesktop: true, filesFromDesktop: false, printing: false, watermark: [],
    })
    expect(poolCreateSchema.safeParse(body).success).toBe(true)
  })

  it('starts with 1 server, 10 sessions, no licence server and the first domain', async () => {
    const onSubmit = apps()
    type('Name', 'office')
    expect(await sent(onSubmit)).toMatchObject({ serverCount: 1, sessionsPerServer: 10, licenseServer: null, domainId: 'dom1' })
  })

  it('sends a pool of desktops with none of the fields of the servers, after a detour by the other type too', async () => {
    const onSubmit = apps()
    type('Name', 'sales')
    type('Number of servers', '7')
    fireEvent.click(button('Desktops'))
    pick('Template', /win2025-tpl/)
    const body = await sent(onSubmit)
    expect(body).toStrictEqual({
      type: 'persistent', name: 'sales', connectionId: 'c1', vdcId: null, templateVmid: 28800, templateNode: 'pve1', namePattern: 'vdi-{n}',
      minSize: 0, maxSize: 5, spareCount: 1, maxConcurrentPerNode: 2, desktopNetworks: ['10.1.0.0/24'], enabled: true,
      idleMinutes: null, signOutMinutes: null, powerPolicy: 'none', allowRestart: true,
      clipboardToDesktop: true, clipboardFromDesktop: false, filesToDesktop: true, filesFromDesktop: false, printing: false, watermark: [],
    })
    expect(poolCreateSchema.safeParse(body).success).toBe(true)
  })

  it('has no field of the desktops for applications, not even disabled', () => {
    apps()
    for (const label of ['Maximum', 'Spare', 'Create all desktops up front']) expect(screen.queryByLabelText(label)).toBeNull()
    expect(screen.queryByRole('radiogroup')).toBeNull()
    expect(screen.queryByRole('radio')).toBeNull()
    expect(screen.getByRole('dialog').textContent).not.toMatch(/reserve|spare|up front|Windows account/i)
    cleanup()
    open()
    for (const label of ['Number of servers', 'Sessions per server', 'Microsoft RDS licence server (optional)']) expect(screen.queryByLabelText(label)).toBeNull()
  })

  it('keeps what was typed when the type is changed and changed back', () => {
    open()
    type('Name', 'office')
    type('Desktop names', 'srv-{n}')
    type('Maximum', '9')
    type('Desktop networks', '10.9.0.0/24')
    fireEvent.click(screen.getByLabelText('Active'))
    const template = () => screen.getByRole('combobox', { name: 'Template' }).textContent
    expect(template()).toContain('deb-tpl')
    fireEvent.click(button('Applications'))
    const value = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value
    expect([value('Name'), value('Server names'), value('Server networks')]).toEqual(['office', 'srv-{n}', '10.9.0.0/24'])
    expect((screen.getByLabelText('Active') as HTMLInputElement).checked).toBe(false)
    type('Number of servers', '4')
    fireEvent.click(button('Desktops'))
    expect(value('Maximum')).toBe('9')
    // The Linux template was only out of place for servers.
    expect(template()).toContain('deb-tpl')
    fireEvent.click(button('Applications'))
    expect(value('Number of servers')).toBe('4')
  })

  it('offers no Linux template for servers, and says which one is needed when there is no other', () => {
    apps()
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Template' }))
    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(['win2025-tpl · #28800 · pve1'])
    cleanup()
    // The versions of a prepared one, as they come: the newest first, and chosen.
    apps({ options: { ...OPTIONS, templates: [{ ...WIN, vmid: 123, name: 'Windows', version: 2 }, { ...WIN, vmid: 103, name: 'Windows', version: 1 }] } })
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Template' }))
    expect(screen.getAllByRole('option').map(o => [o.textContent, o.getAttribute('aria-selected')])).toEqual([['Windows · Version 2 · #123 · pve1', 'true'], ['Windows · Version 1 · #103 · pve1', 'false']])
    cleanup()
    apps({ options: { ...OPTIONS, templates: [LINUX] } })
    type('Name', 'office')
    expect(screen.getByText('A Windows Server 2019 template or later is needed.')).toBeTruthy()
    expect(save().disabled).toBe(true)
  })

  it('takes no template whose system could not be read', () => {
    apps({ options: { ...OPTIONS, templates: [{ ...WIN, os: { type: 'other', name: null } }] } })
    type('Name', 'office')
    expect(screen.getByRole('combobox', { name: 'Template', description: 'A Windows Server 2019 template or later is needed.' }).textContent).toContain('win2025-tpl')
    expect(save().disabled).toBe(true)
  })

  it('keeps the template and the domain it shows when others come before them in the lists', async () => {
    const onSubmit = vi.fn(async (_body: unknown): Promise<string | null> => null)
    const dialog = (options: typeof OPTIONS) => <PoolDialog open options={options} onClose={vi.fn()} onSubmit={onSubmit} />
    const { rerender } = renderWithProviders(dialog(OPTIONS))
    fireEvent.click(button('Applications'))
    type('Name', 'office')
    rerender(dialog({ ...OPTIONS, templates: [{ ...WIN, vmid: 28900, name: 'new-tpl' }, ...OPTIONS.templates], domains: [{ id: 'dom0', name: 'Annex' }, ...DOMAINS] }))
    expect(await sent(onSubmit)).toMatchObject({ templateVmid: 28800, domainId: 'dom1' })
  })

  it('asks for another domain when the one chosen is no longer offered', () => {
    const dialog = (domains: typeof DOMAINS) => <PoolDialog open options={{ ...OPTIONS, domains }} onClose={vi.fn()} onSubmit={vi.fn()} />
    const { rerender } = renderWithProviders(dialog(DOMAINS))
    fireEvent.click(button('Applications'))
    type('Name', 'office')
    pick('Domain', 'Factory')
    expect(save().disabled).toBe(false)
    rerender(dialog([DOMAINS[0]]))
    expect(save().disabled).toBe(true)
    pick('Domain', 'Head office')
    expect(save().disabled).toBe(false)
  })

  it('says that a domain is needed first when none is offered', () => {
    apps({ options: { ...OPTIONS, domains: [] } })
    type('Name', 'office')
    expect(screen.getByText('A domain is needed first, added in the Portals tab, then lent by the provider.')).toBeTruthy()
    expect(save().disabled).toBe(true)
  })

  it.each([
    ['Number of servers', '0', 'From 1 to 20'], ['Number of servers', '21', 'From 1 to 20'], ['Number of servers', '', 'From 1 to 20'],
    ['Sessions per server', '0', 'From 1 to 100'], ['Sessions per server', '101', 'From 1 to 100'],
    ['Microsoft RDS licence server (optional)', 'lic corp', 'Not a DNS name. Example: licences.corp.example.com'],
    ['Microsoft RDS licence server (optional)', 'https://lic.corp.test', 'Not a DNS name. Example: licences.corp.example.com'],
  ])('says in %s what is wrong with "%s", and does not send it', (label, value, text) => {
    apps()
    type('Name', 'office')
    expect(save().disabled).toBe(false)
    expect(screen.queryByText(text)).toBeNull()
    type(label, value)
    expect(screen.getByText(text)).toBeTruthy()
    expect(save().disabled).toBe(true)
  })

  it('says what an administrator has to know, to create such a pool only', () => {
    apps()
    const notice = screen.getByText(/needs a Microsoft RDS licence/).closest('[role="alert"]')!
    expect(notice.classList.contains('MuiAlert-colorInfo')).toBe(true)
    expect([...notice.querySelectorAll('li')].map(l => l.textContent!.split(':')[0])).toEqual(['Licences', 'Files', 'Separation', 'Updates'])
    cleanup()
    open()
    expect(screen.queryByText(/needs a Microsoft RDS licence/)).toBeNull()
    cleanup()
    open({ pool: APPS })
    expect(screen.queryByText(/needs a Microsoft RDS licence/)).toBeNull()
  })

  it('takes for a licence server the names the API takes, and no other', () => {
    const name = (length: number) => `${'a'.repeat(length)}`
    const long = (length: number) => `${name(63)}.${name(63)}.${name(63)}.${name(length - 192)}`
    const cases: Record<string, boolean> = {
      lic: true, 'lic.corp.test': true, 'LIC-01.Corp.Test': true, '1.2': true, '10.0.0.1': true, [name(63)]: true, [long(253)]: true,
      [name(64)]: false, [long(254)]: false, '-lic': false, 'lic-': false, 'lic.-corp': false, 'lic..corp': false, 'lic.': false, '.lic': false,
      'lic_1': false, 'lic corp': false, 'lic:3389': false, 'https://lic': false, 'lic/': false, 'réseau': false, 'lic;x': false,
    }
    for (const [value, valid] of Object.entries(cases)) {
      expect([value, appsSettingsValid({ ...NEW_APPS, licenseServer: value })]).toEqual([value, valid])
      expect([value, dnsName().safeParse(value).success]).toEqual([value, valid])
    }
  })

  it.each([
    ['provider', 'pool_has_desktops', 'This pool has servers: its domain can no longer change'],
    ['name', 'rdp_name_pattern', /Change the server names of the pool\./],
  ])('is refused in the words of servers (%s)', async (_what, code, text) => {
    const onSubmit = vi.fn(async (_body: unknown): Promise<string | null> => code)
    apps({ onSubmit })
    type('Name', 'office')
    fireEvent.click(save())
    const said = await screen.findByText(text)
    expect(said.closest('[role="alert"]')!.textContent).not.toMatch(/desktop/i)
  })

  describe('when a pool of applications is edited', () => {
    it('is shown, cannot be changed and is not sent', async () => {
      const onSubmit = open({ pool: { ...APPS, sessionsPerServer: 12, licenseServer: 'lic.corp.test' } })
      expect(screen.queryByRole('group', { name: 'Type' })).toBeNull()
      expect(screen.getByTestId('vdi-pool-type').textContent).toBe('TypeApplications')
      const body = await sent(onSubmit)
      expect(body).toStrictEqual({ name: 'office', namePattern: 'srv-{n}', serverCount: 3, sessionsPerServer: 12, licenseServer: 'lic.corp.test', maxConcurrentPerNode: 2, enabled: true, idleMinutes: null, signOutMinutes: 120, appsSignOutMinutes: 1, clipboardToDesktop: true, clipboardFromDesktop: false, filesToDesktop: true, filesFromDesktop: false, printing: false, watermark: [] })
      expect(poolPatchSchema.safeParse(body).success).toBe(true)
    })

    it('takes its licence server away', async () => {
      const onSubmit = open({ pool: { ...APPS, licenseServer: 'lic.corp.test' } })
      type('Microsoft RDS licence server (optional)', '')
      expect(await sent(onSubmit)).toMatchObject({ licenseServer: null })
    })

    it('says only below the number of servers there that those in excess stay', () => {
      const text = 'The servers in excess are not deleted.'
      // One of the four is on its way out.
      open({ pool: { ...APPS, counts: { ...COUNTS, total: 4, deleting: 1 } } })
      expect(screen.queryByText(text)).toBeNull()
      type('Number of servers', '2')
      expect(screen.getByText(text)).toBeTruthy()
      expect(save().disabled).toBe(false)
      type('Number of servers', '3')
      expect(screen.queryByText(text)).toBeNull()
    })

    it('has its domain fixed once it has a server, and free before', async () => {
      open({ pool: APPS })
      expect(screen.getByRole('combobox', { name: 'Domain' }).getAttribute('aria-disabled')).toBe('true')
      cleanup()
      const onSubmit = open({ pool: { ...APPS, counts: { ...COUNTS, total: 0 } } })
      pick('Domain', 'Factory')
      expect(await sent(onSubmit)).toMatchObject({ domainId: 'dom2' })
    })
  })

  it('shows the type of a pool of desktops that is edited too, and sends none', async () => {
    const onSubmit = open({ pool: { ...APPS, type: 'persistent', servers: null } })
    expect(screen.getByTestId('vdi-pool-type').textContent).toBe('TypeDesktops')
    const body = await sent(onSubmit)
    for (const key of ['type', 'serverCount', 'sessionsPerServer', 'licenseServer']) expect(body).not.toHaveProperty(key)
  })
})

describe('PoolsTable with a pool of applications', () => {
  const show = (over: Partial<VdiPoolRow> = {}, onDelete: React.ComponentProps<typeof PoolsTable>['onDelete'] = vi.fn(async () => null)) => {
    renderWithProviders(<PoolsTable pools={[{ ...APPS, ...over }]} options={OPTIONS} onEdit={vi.fn()} onDelete={onDelete} onForget={vi.fn()} />)
    return within(screen.getByTestId('vdi-pool-pa'))
  }

  it('says the type of each pool', () => {
    renderWithProviders(<PoolsTable pools={[APPS, { ...APPS, id: 'p1', type: 'persistent', servers: null }]} options={OPTIONS} onEdit={vi.fn()} onDelete={vi.fn()} onForget={vi.fn()} />)
    expect(screen.getByRole('columnheader', { name: 'Type' })).toBeTruthy()
    expect(within(screen.getByTestId('vdi-pool-pa')).getByText('Applications')).toBeTruthy()
    expect(within(screen.getByTestId('vdi-pool-p1')).getByText('Desktops')).toBeTruthy()
  })

  it('counts its servers ready out of those asked for, never as desktops', () => {
    expect(show().getByText('2 servers ready out of 3')).toBeTruthy()
    expect(screen.getByTestId('vdi-pool-pa').textContent).not.toMatch(/assigned|prepared|free|too many|maintenance/)
  })

  it('says how many are too many and in maintenance, when some are', () => {
    const pool = show({ maxSize: 1, servers: { extra: 2, maintenance: 1 } })
    expect(pool.getByText('2 servers ready out of 1')).toBeTruthy()
    expect(pool.getByText('2 too many')).toBeTruthy()
    expect(pool.getByText('1 in maintenance')).toBeTruthy()
  })

  it('says what its update to another version is at', () => {
    const update = { id: 'u1', state: 'running' as const, version: 2, fromVersion: 1, startAt: '', sessions: 'wait' as const, keepOpen: 1, total: 3, done: 1, waitsFor: 0, error: null }
    expect(show({ update }).getByText('Update, 1 of 3')).toBeTruthy()
    cleanup()
    expect(show({ update: { ...update, state: 'stopped', error: 'rdp_boot_failed' } }).getByText('Update stopped, 1 of 3')).toBeTruthy()
    cleanup()
    expect(show({ update: { ...update, state: 'scheduled' } }).queryByText(/Update/)).toBeNull()
  })

  it.each([
    ['rdp_role_failed', /The pool no longer creates servers\..*delete the servers in error/],
    ['rdp_apps_needs_server', /its new servers would fail too/],
    ['rdp_name_pattern', /No server can be created any more/],
  ])('speaks of servers when it is held back by %s', (lastError, text) => {
    show({ lastError })
    const said = screen.getByTestId('vdi-pool-held-pa').textContent!
    expect(said).toMatch(text)
    // The role of Windows, by the name its Server Manager gives it.
    expect(said.replace('Remote Desktop Session Host', '')).not.toMatch(/desktop/i)
  })

  it('says that its servers go with their files, and asks once more when people are signed in', async () => {
    const onDelete = vi.fn(async (_pool: VdiPoolRow, force?: boolean) => (force ? null : 'server_has_sessions'))
    show({}, onDelete)
    fireEvent.click(button('Delete'))
    const dialog = within(await screen.findByRole('dialog'))
    expect(dialog.getByText('Its 3 servers will be destroyed in Proxmox, with the files left on them. Their computers will be deleted from the domain. This cannot be undone.')).toBeTruthy()
    fireEvent.click(dialog.getByRole('button', { name: 'Delete' }))
    expect(await dialog.findByText('People are signed in to its servers. They will lose their unsaved work.')).toBeTruthy()
    expect(onDelete.mock.calls).toEqual([[expect.objectContaining({ id: 'pa' })]])
    fireEvent.click(dialog.getByRole('button', { name: 'Delete anyway' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(onDelete.mock.calls[1]).toEqual([expect.objectContaining({ id: 'pa' }), true])
    // The next deletion starts with the first question.
    fireEvent.click(button('Delete'))
    expect(within(await screen.findByRole('dialog')).queryByText(/People are signed in/)).toBeNull()
  })

  it('asks once more when a server is silent, then forces', async () => {
    const onDelete = vi.fn(async (_pool: VdiPoolRow, force?: boolean) => (force ? null : 'server_silent'))
    show({}, onDelete)
    fireEvent.click(button('Delete'))
    const dialog = within(await screen.findByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: 'Delete' }))
    expect(await dialog.findByText('One of its servers does not answer. People may be signed in to it.')).toBeTruthy()
    expect(dialog.queryByText(/People are signed in/)).toBeNull()
    fireEvent.click(dialog.getByRole('button', { name: 'Delete anyway' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(onDelete.mock.calls.map(c => c.slice(1))).toEqual([[], [true]])
  })
})

describe('ServersTable', () => {
  type Props = React.ComponentProps<typeof ServersTable>
  const show = (servers: VdiDesktopRow[], over: Partial<Props> = {}) => {
    const props: Props = {
      pool: APPS, servers, onMaintenance: vi.fn(async () => {}), onForget: vi.fn(),
      onRemove: vi.fn(async () => null), onCloseSession: vi.fn(async () => null), ...over,
    }
    return { ...props, ...renderWithProviders(<ServersTable {...props} />) }
  }
  const state = () => screen.getByTestId('vdi-desktop-s1-state').textContent!

  it('says so when the pool has no server', () => {
    show([])
    expect(screen.getByText('No server in this pool yet')).toBeTruthy()
  })

  it('shows a server with its load and its sessions, connected or not', () => {
    show([row()])
    const s = within(screen.getByTestId('vdi-desktop-s1'))
    for (const text of ['srv-1', '#131', 'pve1', 'Running', 'Ready', '2 of 10']) expect(s.getByText(text)).toBeTruthy()
    expect(s.getAllByText('25%')).toHaveLength(2)
    expect(s.queryByText('Free')).toBeNull()
    // Nothing deserves attention.
    expect(state()).toBe('Ready')
  })

  it('has a dash for the sessions of a server never seen', () => {
    show([row({}, null, { seenAt: null })])
    expect(screen.getByTestId('vdi-server-s1-sessions').textContent).toBe('-')
  })

  it('shows nobody on a server that is off, whatever its last look says', async () => {
    show([row({ power: 'stopped' })])
    expect(screen.getByTestId('vdi-server-s1-sessions').textContent).toBe('-')
    fireEvent.click(button('People on srv-1'))
    const dialog = within(await screen.findByRole('dialog', { name: 'srv-1' }))
    expect(dialog.getByText('Nobody is signed in.')).toBeTruthy()
    expect(dialog.queryByText('VDILAB\\alice')).toBeNull()
  })

  it('still shows the last look of a server whose power is unknown', () => {
    show([row({ power: 'unknown' })])
    expect(screen.getByTestId('vdi-server-s1-sessions').textContent).toBe('2 of 10')
  })

  it('is not put back in service while the update of its pool is about to replace it', () => {
    const { onMaintenance } = show([row({}, {}, { maintenance: true, updating: true })])
    expect(state()).toBe('Being updated')
    const b = button('End maintenance of srv-1')
    expect(b.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(b)
    expect(onMaintenance).not.toHaveBeenCalled()
  })

  it('says in its state itself that a server is in maintenance, its notes after it', () => {
    show([row({}, { trialDays: 3 }, { maintenance: true })])
    expect(state()).toBe('In maintenance · 3 trial days left')
    const icons = () => [...screen.getByTestId('vdi-desktop-s1-state').querySelectorAll('i')].map(i => i.className)
    expect(icons()).toEqual(['ri-tools-line'])
    cleanup()
    // One that fell in error meanwhile says that instead.
    show([row({ state: 'error', error: 'vm_missing' }, {}, { maintenance: true })])
    expect(state()).toBe('The VM is gone from Proxmox')
    expect(icons()).toEqual(['ri-error-warning-line'])
  })

  it('says the installation of the role', () => {
    show([row({ state: 'provisioning', prepStep: 'role' }, null)])
    expect(state()).toContain('Installing the role')
  })

  it.each([
    [{ trialDays: 14 }, '14 trial days left', {}, {}],
    [{ trialDays: 1 }, '1 trial day left', {}, {}],
    [{ overridden: ['MaxDisconnectionTime', 'LicenseServers'] }, 'Settings imposed by the domain: how long a disconnected session is kept, licence server', {}, {}],
    [{ welcomeMessage: true }, 'Welcome message of the domain', {}, {}],
    [{ roleInService: false }, 'The role is no longer in service', {}, {}],
    [{}, 'No answer for 7 min', {}, { seenAt: minutesAgo(7) }],
    // Never seen: from its last change, which made it ready.
    [null, 'No answer for 7 min', {}, { seenAt: null, changedAt: minutesAgo(7) }],
  ])('says what deserves attention: %o, "%s"', (info, text, over, server) => {
    show([row(over, info, server)])
    expect(within(screen.getByTestId('vdi-desktop-s1-state')).getByText(text)).toBeTruthy()
    expect(state()).toBe(`Ready · ${text}`)
  })

  it.each([
    ['15 trial days', row({}, { trialDays: 15 }), APPS],
    ['a trial beside a licence server', row({}, { trialDays: 3 }), { ...APPS, licenseServer: 'lic.corp.test' }],
    ['a trial that Windows does not tell', row({}, { trialDays: null }), APPS],
    ['a look 4 minutes old', row({}, {}, { seenAt: minutesAgo(4), changedAt: minutesAgo(60) }), APPS],
    ['a server never seen that has been ready for 4 minutes', row({}, null, { seenAt: null, changedAt: minutesAgo(4) }), APPS],
    ['a server never seen that is off', row({ power: 'stopped' }, null, { seenAt: null, changedAt: minutesAgo(60) }), APPS],
    ['an old look on a server that is off', row({ power: 'stopped' }, {}, { seenAt: new Date(Date.now() - 3_600_000).toISOString() }), APPS],
  ])('says nothing of %s', (_what, server, pool) => {
    show([server], { pool })
    expect(state()).toBe('Ready')
  })

  it.each([
    ['the welcome message what it does', row({}, { welcomeMessage: true }), 'Welcome message of the domain', 'Windows waits for a key before the application opens.'],
    ['a server that is silent what to check', row({}, null, { seenAt: null, changedAt: minutesAgo(7) }), 'No answer for 7 min', 'Check that it is on and that its QEMU agent works.'],
  ])('says on %s, to the keyboard too', async (_what, server, text, help) => {
    show([server])
    const note = screen.getByText(text).closest<HTMLElement>('[tabindex]')!
    expect(note.tabIndex).toBe(0)
    expect(getComputedStyle(note).whiteSpace).toBe('nowrap')
    fireEvent.mouseOver(note)
    expect((await screen.findByRole('tooltip')).textContent).toBe(`${text}. ${help}`)
  })

  it('has a name for every setting the domain may impose', () => {
    const t = createTranslator({ locale: 'fr', messages: fr as any, namespace: 'vdi.servers.settings' }) as any
    expect(SERVER_SETTING_NAMES.filter(n => !t.has(n))).toEqual([])
    expect(new Set(SERVER_SETTING_NAMES.map(n => t(n))).size).toBe(6)
  })

  it.each([
    ['ready', {}, ['Delete srv-1', 'People on srv-1', 'Put srv-1 in maintenance', 'Recreate srv-1']],
    ['in error', { state: 'error', error: 'rdp_role_failed' }, ['Delete srv-1', 'Recreate srv-1']],
    ['waiting for its boot', { state: 'provisioning', prepStep: 'boot' }, ['Delete srv-1', 'Recreate srv-1']],
    ['being given its role', { state: 'provisioning', prepStep: 'role' }, []],
    ['being destroyed', { state: 'deleting' }, []],
    ['whose computer cannot leave the domain', { state: 'deleting', error: 'ad_refused' }, ['Forget srv-1']],
  ])('offers on a server %s only what it allows, and never to give it to a user', (_what, over, names) => {
    show([row(over)])
    expect(within(screen.getByTestId('vdi-desktop-s1')).queryAllByRole('button').map(b => b.getAttribute('aria-label')).sort()).toEqual(names)
    for (const name of [/assign/i, /^free/i, /certificate/i, /more actions/i]) noButton(name)
  })

  it('goes in and out of maintenance at once, the button saying which', () => {
    const { onMaintenance } = show([row(), row({ id: 's2', name: 'srv-2' }, {}, { maintenance: true })])
    fireEvent.click(button('Put srv-1 in maintenance'))
    fireEvent.click(button('End maintenance of srv-2'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(vi.mocked(onMaintenance).mock.calls).toEqual([[expect.objectContaining({ id: 's1' }), true], [expect.objectContaining({ id: 's2' }), false]])
  })

  it('takes no second click on the maintenance until the first is answered, on that server alone', async () => {
    let answer = () => {}
    const onMaintenance = vi.fn(() => new Promise<void>(resolve => { answer = resolve }))
    show([row(), row({ id: 's2', name: 'srv-2' })], { onMaintenance })
    const b = button('Put srv-1 in maintenance')
    fireEvent.click(b)
    expect(b.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(b)
    expect(onMaintenance).toHaveBeenCalledTimes(1)
    expect(button('Put srv-2 in maintenance').getAttribute('aria-disabled')).toBeNull()
    await act(async () => answer())
    expect(b.getAttribute('aria-disabled')).toBeNull()
    fireEvent.click(b)
    expect(onMaintenance).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['Delete srv-1', row({}, {}, { maintenance: true })],
    ['People on srv-1', row()],
    ['Forget srv-1', row({ state: 'deleting', error: 'ad_unreachable' })],
  ])('closes the dialog of "%s" with its server, and never opens it again by itself', async (name, server) => {
    const props = show([server])
    const again = (servers: VdiDesktopRow[]) => props.rerender(<ServersTable {...props} servers={servers} />)
    fireEvent.click(button(name))
    expect(await screen.findByRole('dialog')).toBeTruthy()
    again([])
    expect(screen.queryByRole('dialog')).toBeNull()
    again([row({ id: 's9', name: 'srv-9' })])
    expect(screen.queryByRole('dialog')).toBeNull()
    again([server])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each(['Recreate srv-1', 'Delete srv-1'])('keeps "%s" out of use outside of maintenance, and says why', name => {
    const { onRemove } = show([row()])
    const b = screen.getByRole('button', { name, description: 'Put the server in maintenance first.' })
    expect(b.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(b)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(onRemove).not.toHaveBeenCalled()
  })

  describe('to recreate or delete a server', () => {
    const inMaintenance = () => row({}, {}, { maintenance: true })
    const LOST = 'The files left on this server are lost.'
    const SILENT = 'This server does not answer. People may be signed in to it.'

    it.each([
      ['Recreate srv-1', 'Recreate', 'Recreate anyway', 'retry'],
      ['Delete srv-1', 'Delete', 'Delete anyway', 'delete'],
    ])('"%s" says what is lost, then forces only a server that is silent', async (open, confirm, anyway, action) => {
      const onRemove = vi.fn(async (_s: VdiDesktopRow, _a: string, force: boolean) => (force ? null : 'server_silent'))
      show([inMaintenance()], { onRemove })
      fireEvent.click(button(open))
      const dialog = within(await screen.findByRole('dialog'))
      expect(dialog.getByRole('heading', { name: open })).toBeTruthy()
      expect(dialog.getByText(LOST)).toBeTruthy()
      expect(dialog.queryByText(SILENT)).toBeNull()
      expect(dialog.queryByRole('button', { name: anyway })).toBeNull()
      expect(onRemove).not.toHaveBeenCalled()
      fireEvent.click(dialog.getByRole('button', { name: confirm }))
      expect(await dialog.findByText(SILENT)).toBeTruthy()
      expect(onRemove.mock.calls).toEqual([[expect.objectContaining({ id: 's1' }), action, false]])
      fireEvent.click(dialog.getByRole('button', { name: anyway }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(onRemove.mock.calls[1]).toEqual([expect.objectContaining({ id: 's1' }), action, true])
    })

    it.each([
      ['server_has_sessions', /Sessions are still open.*Close them, or wait until everybody has left\./],
      ['server_not_in_maintenance', /Put the server in maintenance first/],
      ['server_not_replaced', /This server would not be replaced.*Otherwise, delete the server\./],
      ['no_answer', /ProxCenter has not answered in time/],
      ['from_the_future', /The operation failed.*from_the_future/],
    ])('says %s in the dialog, and never forces after it', async (code, text) => {
      const onRemove = vi.fn(async () => code as string | null)
      show([inMaintenance()], { onRemove })
      fireEvent.click(button('Delete srv-1'))
      const dialog = within(await screen.findByRole('dialog'))
      fireEvent.click(dialog.getByRole('button', { name: 'Delete' }))
      expect((await dialog.findByRole('alert')).textContent).toMatch(text)
      expect(dialog.queryByRole('button', { name: 'Delete anyway' })).toBeNull()
      fireEvent.click(dialog.getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(onRemove).toHaveBeenCalledTimes(2))
      expect(onRemove.mock.calls.map(c => (c as unknown[])[2])).toEqual([false, false])
    })

    it('goes back to asking when a forced deletion finds people after all', async () => {
      const answers = ['server_silent', 'server_has_sessions', null]
      const onRemove = vi.fn(async (_s: VdiDesktopRow, _a: string, _f: boolean) => answers.shift()!)
      show([inMaintenance()], { onRemove })
      fireEvent.click(button('Delete srv-1'))
      const dialog = within(await screen.findByRole('dialog'))
      fireEvent.click(dialog.getByRole('button', { name: 'Delete' }))
      fireEvent.click(await dialog.findByRole('button', { name: 'Delete anyway' }))
      expect(await dialog.findByText('Sessions are still open')).toBeTruthy()
      fireEvent.click(dialog.getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(onRemove).toHaveBeenCalledTimes(3))
      expect(onRemove.mock.calls.map(c => c[2])).toEqual([false, true, false])
    })

    it('waits for the answer: one request, and the dialog stays', async () => {
      let answer: (code: string | null) => void = () => {}
      const onRemove = vi.fn(() => new Promise<string | null>(resolve => { answer = resolve }))
      show([inMaintenance()], { onRemove })
      fireEvent.click(button('Delete srv-1'))
      const dialog = within(await screen.findByRole('dialog'))
      const confirm = dialog.getByRole('button', { name: 'Delete' })
      fireEvent.click(confirm)
      fireEvent.click(confirm)
      expect(confirm.getAttribute('aria-disabled')).toBe('true')
      expect((dialog.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true)
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
      expect(screen.getByRole('dialog')).toBeTruthy()
      expect(onRemove).toHaveBeenCalledTimes(1)
      await act(async () => answer(null))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })
  })

  it.each(['server_silent', null])('keeps a late answer about one server away from the removal of another (%s)', async code => {
    let answer: (code: string | null) => void = () => {}
    const onRemove = vi.fn(() => new Promise<string | null>(resolve => { answer = resolve }))
    const other = row({ id: 's2', name: 'srv-2' }, {}, { maintenance: true })
    const props = show([row({}, {}, { maintenance: true }), other], { onRemove })
    fireEvent.click(button('Delete srv-1'))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
    props.rerender(<ServersTable {...props} servers={[other]} />)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(button('Delete srv-2'))
    const dialog = within(await screen.findByRole('dialog', { name: 'Delete srv-2' }))
    expect(dialog.getByRole('button', { name: 'Delete' }).getAttribute('aria-disabled')).toBeNull()
    await act(async () => answer(code))
    expect(screen.getByRole('dialog', { name: 'Delete srv-2' })).toBeTruthy()
    // Forced there, a server that was never asked would go with the people on it.
    expect(dialog.queryByRole('button', { name: 'Delete anyway' })).toBeNull()
    expect(dialog.queryByRole('alert')).toBeNull()
  })

  it('says under the table what to do for a server in error, naming it a server', () => {
    show([row({ state: 'error', error: 'rdp_role_failed' })])
    const text = screen.getByTestId('vdi-remedy-rdp_role_failed').textContent!
    expect(text).toContain('Then recreate the server.')
    expect(text).not.toContain('desktop')
  })

  it('calls a server a server in its state, on its tooltip and in what to do', async () => {
    show([row({ state: 'error', error: 'rdp_domain_not_found' })])
    const cell = within(screen.getByTestId('vdi-desktop-s1-state')).getByText('The server does not find the domain')
    fireEvent.mouseOver(cell)
    const remedy = "Check the DNS server that the pool's networks give the servers: it must know the domain. Then recreate the server."
    expect((await screen.findByRole('tooltip')).textContent).toBe(`The server does not find the domain. ${remedy}`)
    expect(screen.getByTestId('vdi-remedy-rdp_domain_not_found').textContent).toBe(`The server does not find the domain${remedy}`)
  })

  it('forgets the computer of a server whose VM is gone, after a word', () => {
    const { onForget } = show([row({ state: 'deleting', error: 'ad_unreachable' })])
    fireEvent.click(button('Forget srv-1'))
    expect(onForget).not.toHaveBeenCalled()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Forget this computer' }))
    expect(onForget).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 's1' }))
  })

  describe('the people on a server', () => {
    const people = async () => {
      fireEvent.click(button('People on srv-1'))
      return within(await screen.findByRole('dialog', { name: 'srv-1' }))
    }

    it('are listed, connected or not', async () => {
      show([row()])
      const dialog = await people()
      const rows = dialog.getAllByRole('row').slice(1).map(r => within(r).getAllByRole('cell').slice(0, 2).map(c => c.textContent))
      expect(rows).toEqual([['VDILAB\\alice', 'Connected'], ['VDILAB\\bob', 'Disconnected']])
    })

    it.each([
      ['nobody', row({}, { sessions: [] }), 'Nobody is signed in.'],
      ['a server never seen, which does not say that nobody is there', row({}, null, { seenAt: null }), 'This server has not answered yet.'],
      ['a list that is old', row({}, {}, { seenAt: new Date(Date.now() - 20 * 60_000).toISOString() }), 'No answer for 20 min'],
    ])('are told apart from %s', async (_what, server, text) => {
      show([server])
      expect((await people()).getByText(text)).toBeTruthy()
    })

    it('have the same room above the text in both questions, of a closing and of a removal', async () => {
      const room = (dialog: HTMLElement) => getComputedStyle(dialog.querySelector('.MuiDialogContent-root')!).paddingTop
      show([row({}, {}, { maintenance: true })])
      fireEvent.click(button('Delete srv-1'))
      const removal = room(await screen.findByRole('dialog', { name: 'Delete srv-1' }))
      expect(removal).toBe('20px')
      fireEvent.click(button('Cancel'))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      fireEvent.click((await people()).getByRole('button', { name: 'Close the session of VDILAB\\bob' }))
      expect(room(await screen.findByRole('dialog', { name: /^Close the session/ }))).toBe(removal)
    })

    it('are signed out one at a time, after a word that names the person and what is lost', async () => {
      const { onCloseSession } = show([row()])
      const dialog = await people()
      fireEvent.click(dialog.getByRole('button', { name: 'Close the session of VDILAB\\bob' }))
      const confirm = within(await screen.findByRole('dialog', { name: 'Close the session of VDILAB\\bob?' }))
      expect(confirm.getByText('Unsaved work is lost.')).toBeTruthy()
      expect(onCloseSession).not.toHaveBeenCalled()
      fireEvent.click(confirm.getByRole('button', { name: 'Close the session' }))
      await waitFor(() => expect(onCloseSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 's1' }), BOB))
      await waitFor(() => expect(screen.queryByRole('dialog', { name: /^Close the session/ })).toBeNull())
      expect(await screen.findByRole('dialog', { name: 'srv-1' })).toBeTruthy()
    })

    it.each([
      ['session_gone', 'This session is already closed'],
      ['server_silent', 'No answer from the server: the session may be closed already.'],
      ['session_close_failed', 'Windows did not close the session (details in the ProxCenter log)'],
    ])('stay listed after %s, which is said', async (code, text) => {
      show([row()], { onCloseSession: vi.fn(async () => code) })
      const dialog = await people()
      fireEvent.click(dialog.getByRole('button', { name: 'Close the session of VDILAB\\alice' }))
      fireEvent.click(within(await screen.findByRole('dialog', { name: /^Close the session/ })).getByRole('button', { name: 'Close the session' }))
      expect((await screen.findByText(text)).closest('[role="alert"]')).toBeTruthy()
      await waitFor(() => expect(screen.queryByRole('dialog', { name: /^Close the session/ })).toBeNull())
      // Not said again the next time the dialog is opened.
      fireEvent.click(await screen.findByRole('button', { name: 'Close' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect((await people()).queryByText(text)).toBeNull()
    })

    it('follow the list, and their dialog closes with its server', async () => {
      const props = show([row()])
      const dialog = await people()
      const again = (servers: VdiDesktopRow[]) => props.rerender(<ServersTable pool={APPS} servers={servers} onMaintenance={props.onMaintenance} onForget={props.onForget} onRemove={props.onRemove} onCloseSession={props.onCloseSession} />)
      again([row({}, { sessions: [BOB] })])
      expect(dialog.queryByText('VDILAB\\alice')).toBeNull()
      expect(dialog.getByText('VDILAB\\bob')).toBeTruthy()
      again([row({ id: 's2', name: 'srv-2' })])
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      // Back in the list, it does not open by itself.
      again([row()])
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('are told nothing of a late answer about another server, nor kept waiting by it', async () => {
      let answer: (code: string | null) => void = () => {}
      const onCloseSession = vi.fn(() => new Promise<string | null>(resolve => { answer = resolve }))
      const other = row({ id: 's2', name: 'srv-2' })
      const props = show([row(), other], { onCloseSession })
      const closing = async (server: string) => {
        fireEvent.click(await screen.findByRole('button', { name: `People on ${server}` }))
        fireEvent.click(within(await screen.findByRole('dialog', { name: server })).getByRole('button', { name: 'Close the session of VDILAB\\alice' }))
        return within(await screen.findByRole('dialog', { name: /^Close the session/ })).getByRole('button', { name: 'Close the session' })
      }
      fireEvent.click(await closing('srv-1'))
      props.rerender(<ServersTable {...props} servers={[other]} />)
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      const confirm = await closing('srv-2')
      expect(confirm.getAttribute('aria-disabled')).toBeNull()
      await act(async () => answer('session_gone'))
      expect(screen.queryByText('This session is already closed')).toBeNull()
      // The question about the other server is still there.
      expect(screen.getByRole('dialog', { name: /^Close the session/ })).toBeTruthy()
    })

    it('are shown as plain text, however they are named', async () => {
      const account = `VDILAB\\<b>${'x'.repeat(50)}</b>`
      show([row({}, { sessions: [{ ...ALICE, account }] })])
      const text = (await people()).getByText(account)
      expect(text.classList.contains('MuiTypography-noWrap')).toBe(true)
      expect(text.getAttribute('aria-label')).toBe(account)
    })
  })
})

describe('VdiOverview with application servers', () => {
  const BY0 = { provisioning: 0, ready: 0, assigned: 0, in_use: 0, deleting: 0, error: 0 }
  const poolOf = (over: Partial<VdiOverviewData['pools'][number]>) => ({ id: 'p1', name: 'sales', type: 'persistent' as const, templateName: null, connectionName: 'PVE', byState: BY0, enabled: true, maxSize: 3, ready: 0, held: 0, total: 0, lastError: null, ...over })
  const DATA: VdiOverviewData = {
    desktops: BY0, sessions24h: [], peakSessions24h: 0, nodes: [], openSessions: 0, vdiUsers: 0, portals: null, resources: null,
    pools: [poolOf({}), poolOf({ id: 'pa', name: 'office', type: 'apps', byState: { ...BY0, ready: 2, provisioning: 1 }, ready: 2, total: 3 })],
    alerts: [{ kind: 'server_trial_ending', poolId: 'pa', desktopId: 's1', name: 'srv-1', count: 9 }], recentSessions: [],
    servers: { total: 3, ready: 2, maintenance: 1, sessions: 12 },
  }

  it('has a tile for the servers, that leads to their pool, only where there are some', () => {
    const onNavigate = vi.fn()
    renderWithProviders(<VdiOverview overview={DATA} onNavigate={onNavigate} />)
    const tile = screen.getByTestId('vdi-tile-servers')
    expect(tile.textContent).toBe('Servers2 / 312 sessions · 1 in maintenance')
    fireEvent.click(tile)
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith('desktops', 'pa')
    cleanup()
    renderWithProviders(<VdiOverview overview={{ ...DATA, servers: { ...DATA.servers!, maintenance: 0 } }} />)
    expect(screen.getByTestId('vdi-tile-servers').textContent).toBe('Servers2 / 312 sessions')
    cleanup()
    renderWithProviders(<VdiOverview overview={{ ...DATA, servers: null }} />)
    expect(screen.queryByTestId('vdi-tile-servers')).toBeNull()
  })

  it('warns of a trial about to end, and leads to its pool from the mouse and the keyboard', () => {
    const onNavigate = vi.fn()
    renderWithProviders(<VdiOverview overview={DATA} onNavigate={onNavigate} />)
    const alert = screen.getByTestId('vdi-alert-server_trial_ending')
    expect(alert.textContent).toBe('Server srv-1: 9 trial days left')
    expect(alert.querySelector('i.ri-hourglass-line')).toBeTruthy()
    fireEvent.click(alert)
    fireEvent.keyDown(alert, { key: 'Enter' })
    expect(onNavigate.mock.calls).toEqual([['desktops', 'pa'], ['desktops', 'pa']])
  })

  it('names a server in trouble a server, with why, in the list and on the tile', () => {
    const alerts: VdiOverviewData['alerts'] = [{ kind: 'desktop_error', poolId: 'pa', desktopId: 's1', name: 'srv-1', code: 'rdp_boot_failed' }, { kind: 'pool_error', poolId: 'pa', name: 'office', code: 'rdp_name_pattern' }]
    renderWithProviders(<VdiOverview overview={{ ...DATA, alerts }} />)
    expect(screen.getByTestId('vdi-alert-desktop_error').textContent).toBe('Server srv-1 is in error (The server did not start)')
    expect(screen.getByTestId('vdi-alert-pool_error').textContent).toBe('Pool office cannot be provisioned (Windows does not accept the server names)')
    expect(screen.getByTestId('vdi-tile-alerts').textContent).toContain('Server srv-1 is in error')
    cleanup()
    renderWithProviders(<VdiOverview overview={{ ...DATA, alerts: [{ ...alerts[0], poolId: 'p1', name: 'vdi-1' }] }} />)
    expect(screen.getByTestId('vdi-alert-desktop_error').textContent).toBe('Desktop vdi-1 is in error (The desktop did not start)')
  })

  it('counts the desktops of a node only where there are some', () => {
    const node = { connectionId: 'c1', node: 'pve1', cpuUsed: 1, cpuTotal: 8, memUsed: 1, memTotal: 8, desktops: 0, running: 0, nodeCpuTotal: 16, nodeMemTotal: 64 }
    renderWithProviders(<VdiOverview overview={{ ...DATA, portals: { total: 0, online: 0 }, nodes: [node, { ...node, node: 'pve2', desktops: 2 }] }} />)
    expect(screen.getByTestId('vdi-node-row-pve1').textContent).toMatch(/^pve1CPU/)
    expect(within(screen.getByTestId('vdi-node-row-pve2')).getByText('0 desktops running of 2')).toBeTruthy()
  })

  it('makes a button only of the alerts that lead somewhere', () => {
    renderWithProviders(<VdiOverview overview={{ ...DATA, alerts: [{ kind: 'pool_full', poolId: 'p1', name: 'sales' }, { kind: 'domain_locked', domainId: 'd', name: 'corp' }] }} onNavigate={vi.fn()} />)
    expect(screen.getByTestId('vdi-alert-pool_full').getAttribute('role')).toBe('button')
    expect(screen.getByTestId('vdi-alert-domain_locked').getAttribute('role')).toBeNull()
  })

  it('shows a pool of applications by its servers, never by assigned desktops', () => {
    renderWithProviders(<VdiOverview overview={DATA} />)
    const pool = screen.getByTestId('vdi-overview-pool-pa')
    expect(within(pool).getByText('2 ready')).toBeTruthy()
    expect(within(pool).getByText('1 provisioning')).toBeTruthy()
    expect(within(pool).getByText('2 / 3')).toBeTruthy()
    expect(pool.textContent).not.toMatch(/free|assigned/)
    // The gauge of the held desktops turns red when full: servers that are all ready are no trouble.
    expect(within(pool).queryByRole('progressbar')).toBeNull()
    expect(within(screen.getByTestId('vdi-overview-pool-p1')).getByRole('progressbar')).toBeTruthy()
  })
})

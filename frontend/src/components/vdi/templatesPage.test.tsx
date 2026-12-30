/**
 * roadmap#285: the VDI tab of /automation/templates. Who sees it, who sees
 * nothing else, and what it asks the routes for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

// Before the shared setup, which has an address of its own for every page: the first mock that is read stays.
import TemplatesPage from '@/app/(dashboard)/automation/templates/page'

import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'

const answers: Record<string, unknown> = {}
const failing = new Set<string>()
const urls = new Set<string>()
const mutate = vi.fn(async () => undefined)
vi.mock('@/hooks/useSWRFetch', () => ({
  useSWRFetch: (url: string | null) => {
    if (url) urls.add(url)
    return { data: url ? answers[url] : undefined, error: url && failing.has(url) ? new Error('boom') : undefined, mutate }
  },
}))
const setPageInfo = vi.hoisted(() => vi.fn())
vi.mock('@/contexts/PageTitleContext', () => ({ usePageTitle: () => ({ setPageInfo }) }))

const access = vi.hoisted(() => ({ held: [] as string[], whole: true, licensed: true, loading: false, licenseLoading: false, query: '' }))
vi.mock('@/contexts/RBACContext', () => ({
  useRBAC: () => ({
    loading: access.loading,
    hasPermission: (p: string) => access.held.includes(p),
    hasAnyPermission: (ps: string[]) => ps.some(p => access.held.includes(p)),
    hasGlobalPermission: (p: string) => access.whole && access.held.includes(p),
  }),
}))
vi.mock('@/contexts/LicenseContext', () => ({ Features: { VDI: 'vdi' }, useLicense: () => ({ loading: access.licenseLoading, hasFeature: () => access.licensed }) }))
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(access.query), useRouter: () => ({ replace: vi.fn(), push: vi.fn() }), usePathname: () => '/automation/templates' }))
vi.mock('@/components/templates', () => ({
  ImageCatalogTab: () => <div data-testid='catalog' />, BlueprintsTab: () => <div />, DeploymentsTab: () => <div />, DeployWizard: ({ open }: { open: boolean }) => (open ? <div data-testid='wizard' /> : null),
}))

const TEMPLATES = '/api/v1/vdi/templates', OPTIONS = '/api/v1/vdi/options'
const GIB = 1024 ** 3
const BUILD = { id: 'b1', connectionId: 'c1', vdcId: null, sourceVmid: 125, sourceNode: 'pve1', vmid: 900, node: 'pve1', name: 'win11-rdp', note: null, system: 'windows', step: 'sysprep', stepAt: '', error: null, errorDetail: null, createdAt: '' }
/** One that is ready, as the server lists it. */
const template = (over: Record<string, unknown> = {}) => ({
  key: 'b1', build: { ...BUILD, step: 'done' }, connectionId: 'c1', vdcId: null, location: 'PVE-PROD', vmid: 900, node: 'pve1', name: 'win11-rdp', note: null as string | null, system: 'windows',
  cpu: 4, memory: 8 * GIB, presence: 'there', source: { vmid: 125, name: 'win11-src', node: 'pve1', power: 'stopped' },
  pools: [{ id: 'p1', name: 'sales', type: 'persistent', total: 2, enabled: true }, { id: 'p2', name: 'office', type: 'apps', total: 1, enabled: false }], ...over,
})
const tabs = () => screen.getAllByRole('tab').map(tab => tab.textContent)

let fetchSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  for (const k of Object.keys(answers)) delete answers[k]
  failing.clear()
  urls.clear()
  Object.assign(access, { held: ['automation.view', 'vm.create', 'vdi.manage'], whole: true, licensed: true, loading: false, licenseLoading: false, query: '' })
  window.localStorage.clear()
  mutate.mockClear()
  answers[TEMPLATES] = { data: [template()] }
  answers[OPTIONS] = { data: { connections: [{ id: 'c1', name: 'PVE-PROD' }], vdcs: [], templates: [] } }
  fetchSpy = vi.fn(async () => new Response(JSON.stringify({ data: {} }), { status: 200 }))
  vi.stubGlobal('fetch', fetchSpy)
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('who sees the VDI tab', () => {
  it('comes last for an administrator of the VDI, the catalogue still first', () => {
    renderWithProviders(<TemplatesPage />)
    expect(tabs()).toHaveLength(4)
    expect(tabs()[3]).toBe('VDI')
    expect(screen.getByTestId('catalog')).toBeTruthy()
  })

  it.each([
    ['without the right', { held: ['automation.view', 'vm.create'] }],
    ['with the right on a part of the tenant', { whole: false }],
    ['without the licence', { licensed: false }],
  ])('is not there %s, even asked for by its address, and nothing is asked of the VDI', (_what, over) => {
    Object.assign(access, over, { query: 'tab=vdi' })
    renderWithProviders(<TemplatesPage />)
    expect(tabs()).toHaveLength(3)
    expect(screen.queryByTestId('vdi-templates')).toBeNull()
    expect(screen.getByTestId('catalog')).toBeTruthy()
    expect([...urls]).toEqual([])
  })

  it('is alone for who has no right but that one', () => {
    access.held = ['vdi.manage']
    renderWithProviders(<TemplatesPage />)
    expect(tabs()).toEqual(['VDI'])
    expect(screen.getByTestId('vdi-templates')).toBeTruthy()
    expect(screen.queryByTestId('catalog')).toBeNull()
    expect(setPageInfo).toHaveBeenLastCalledWith('Templates', 'VDI', expect.anything())
  })

  it.each(['loading', 'licenseLoading'] as const)('shows no tab before the rights and the licence are known: %s', what => {
    access[what] = true
    renderWithProviders(<TemplatesPage />)
    expect(screen.queryByRole('tab')).toBeNull()
  })

  it('keeps what is open while the rights are read again, then follows them', async () => {
    access.query = 'tab=vdi'
    const { rerender } = renderWithProviders(<TemplatesPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Prepare a template' }))
    const form = await screen.findByRole('dialog')
    Object.assign(access, { loading: true, whole: false })
    rerender(<TemplatesPage />)
    expect(screen.getByRole('dialog')).toBe(form)
    access.loading = false
    rerender(<TemplatesPage />)
    expect(screen.queryByTestId('vdi-templates')).toBeNull()
    expect(screen.getByTestId('catalog')).toBeTruthy()
  })

  it('opens the deployment of the address over the VDI tab', () => {
    access.query = 'tab=vdi&deployment=d1'
    renderWithProviders(<TemplatesPage />)
    expect(screen.getByTestId('wizard')).toBeTruthy()
    expect(screen.getByTestId('vdi-template-b1')).toBeTruthy()
  })

  it('opens from the form of a pool', () => {
    access.query = 'tab=vdi'
    renderWithProviders(<TemplatesPage />)
    expect(screen.getByTestId('vdi-template-b1')).toBeTruthy()
  })
})

describe('the VDI tab', () => {
  beforeEach(() => { access.query = 'tab=vdi' })
  const sheet = (key = 'b1') => within(screen.getByTestId(`vdi-template-${key}`))
  const row = (key = 'b1') => within(screen.getByTestId(`vdi-template-row-${key}`))
  const show = (...rows: Array<Record<string, unknown>>) => {
    answers[TEMPLATES] = { data: rows }
    return renderWithProviders(<TemplatesPage />)
  }
  const inTable = () => window.localStorage.setItem('templates-view-vdi', 'table')
  const building = (over: Record<string, unknown>) => template({ presence: 'unknown', build: { ...BUILD, ...over } })
  const button = (name: string, key?: string) => sheet(key).getByRole('button', { name }) as HTMLButtonElement
  const buttons = (key?: string) => sheet(key).queryAllByRole('button').map(b => b.textContent)
  const sent = () => fetchSpy.mock.calls.map(([url, init]) => [init.method, url, init.body && JSON.parse(init.body)])
  const refuse = (error: string, more = {}, status = 409) => fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ error, ...more }), { status }))

  it('shows a prepared template with its source, its figures and its pools', () => {
    show(template({ note: 'Office 2024' }))
    expect(screen.getByRole('heading', { name: 'win11-rdp' })).toBeTruthy()
    expect(sheet().getByText('Office 2024')).toBeTruthy()
    expect(sheet().getAllByRole('definition').map(d => d.textContent)).toEqual(['4 vCPU', '8 GB', 'win11-src #125', 'pve1', 'PVE-PROD'])
    expect(sheet().getAllByRole('row').slice(1).map(r => within(r).getAllByRole('cell').map(c => c.textContent))).toEqual([
      ['sales', 'Desktops', '2 desktops', 'Active'], ['office', 'Applications', '1 server', 'Disabled'],
    ])
    expect(buttons()).toEqual(['Remove from the list', 'Edit', 'Create a pool'])
  })

  it('shows one made by hand, which only makes pools', () => {
    show(template({ key: 'c1:28600', build: null, source: null, pools: [] }))
    // Without a note, its system is under its name.
    expect(sheet('c1:28600').getByRole('heading', { level: 2 }).nextSibling?.textContent).toBe('Windows')
    expect(sheet('c1:28600').queryByText('Source VM')).toBeNull()
    expect(sheet('c1:28600').getByText('No pool yet')).toBeTruthy()
    expect(buttons('c1:28600')).toEqual(['Create a pool'])
  })

  it.each([
    ['copy', 'Copying, or waiting for another copy'], ['boot', 'Reading the system'], ['sysprep', 'Generalising'], ['wait_off', 'Generalisation in progress'],
    ['stop', 'Shutting the copy down'], ['convert', 'Converting to a template'], ['deleting', 'Deleting the copy'], ['some_future_step', 'In progress'],
  ])('says the step %s in the sheet, the list and the table', (step, text) => {
    const { unmount } = show(building({ step }))
    expect(sheet().getByText(text)).toBeTruthy()
    expect(within(screen.getByRole('list')).getByRole('img', { name: text })).toBeTruthy()
    expect(buttons()).toEqual(['Delete'])
    expect(button('Delete').disabled).toBe(step === 'deleting')
    unmount()
    inTable()
    show(building({ step }))
    expect(row().getByText(text)).toBeTruthy()
  })

  it('says that a preparation failed in both views, why in its sheet, even while its copy is being stopped', async () => {
    const failed = building({ step: 'sysprep', error: 'build_sysprep_failed' })
    const { unmount } = show(failed)
    expect(sheet().getByText('Failed')).toBeTruthy()
    expect(sheet().queryByText('Generalising')).toBeNull()
    expect(screen.getByTestId('vdi-build-failure-b1').textContent).toContain('Sysprep failed')
    unmount()
    inTable()
    show(failed)
    expect(row().getByText('Failed')).toBeTruthy()
    fireEvent.click(screen.getByTestId('vdi-template-row-b1'))
    expect(within(await screen.findByRole('dialog', { name: 'win11-rdp' })).getByTestId('vdi-build-failure-b1')).toBeTruthy()
  })

  it('says a refused destruction of a copy that is being deleted', () => {
    show(building({ step: 'deleting', error: 'destroy_failed' }))
    expect(screen.getByTestId('vdi-build-failure-b1').textContent).toContain('could not be destroyed')
    expect(button('Delete').disabled).toBe(true)
  })

  it('makes no pool of a template that is gone, nor of one whose cluster is silent', () => {
    const { unmount } = show(template({ presence: 'gone', cpu: null, memory: null }))
    expect(sheet().getByText('Not in Proxmox')).toBeTruthy()
    expect(sheet().getAllByRole('definition')[2].textContent).toBe('-')
    expect(button('Create a pool').disabled).toBe(true)
    unmount()
    show(template({ presence: 'unknown' }))
    expect(sheet().queryByText('Not in Proxmox')).toBeNull()
    expect(button('Create a pool').disabled).toBe(true)
  })

  it('has its rows on one line, whose menu offers what the sheet does', async () => {
    inTable()
    show(template({ system: 'windows_server' }), template({ key: 'c1:28600', name: 'debian', system: null, build: null, source: null, pools: [] }))
    expect(row().getAllByRole('cell').slice(0, 6).map(c => c.textContent)).toEqual(['win11-rdp', 'Windows Server', '4 vCPU, 8 GB', 'sales, office', 'win11-src#125', ''])
    expect(row('c1:28600').getAllByRole('cell').slice(1, 6).map(c => c.textContent)).toEqual(['-', '4 vCPU, 8 GB', '-', '-', ''])
    fireEvent.click(row().getByRole('button', { name: 'Actions for win11-rdp' }))
    expect((await screen.findAllByRole('menuitem')).map(i => i.textContent)).toEqual(['Create a pool', 'Edit', 'Remove from the list'])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
    expect(await screen.findByRole('dialog', { name: 'Edit win11-rdp' })).toBeTruthy()
    expect(screen.queryByTestId('vdi-template-b1')).toBeNull()
  })

  it('has its buttons on the row of the tabs, for that tab alone', () => {
    access.query = ''
    renderWithProviders(<TemplatesPage />)
    expect(screen.queryByRole('button', { name: 'Prepare a template' })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'VDI' }))
    const prepare = screen.getByRole('button', { name: 'Prepare a template' })
    expect(screen.getByTestId('vdi-templates').contains(prepare)).toBe(false)
    expect(prepare.parentElement?.parentElement?.parentElement?.contains(screen.getByRole('tablist'))).toBe(true)
    fireEvent.click(screen.getAllByRole('tab')[0])
    expect(screen.getByTestId('catalog')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Prepare a template' })).toBeNull()
  })

  it('opens the form that prepares a template, and not again by itself when the right comes back', async () => {
    const { rerender } = renderWithProviders(<TemplatesPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Prepare a template' }))
    expect(within(await screen.findByRole('dialog')).getByRole('combobox', { name: 'Source VM' })).toBeTruthy()
    access.licensed = false
    rerender(<TemplatesPage />)
    expect(screen.queryByTestId('vdi-templates')).toBeNull()
    access.licensed = true
    rerender(<TemplatesPage />)
    expect(screen.getByTestId('vdi-templates')).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: 'Source VM' })).toBeNull()
  })

  describe('deletes', () => {
    it.each([
      ['a failed one', building({ step: 'error', error: 'build_sysprep_failed' }), 'Delete', /The copy is destroyed/, 'Delete'],
      ['one under way', building({}), 'Delete', /The copy is destroyed/, 'Delete'],
      ['a finished one, whose template stays', template({ pools: [] }), 'Remove from the list', /The template stays/, 'Remove from the list'],
      ['one whose cluster is gone', building({ step: 'error', error: 'build_connection_gone' }), 'Delete', /cannot destroy the copy/, 'Delete'],
      ['one whose copy is gone', building({ step: 'error', error: 'build_copy_missing' }), 'Delete', /only destroys a VM it still recognises/, 'Delete'],
      ['one that was interrupted', building({ step: 'error', error: 'build_interrupted' }), 'Delete', /only destroys a VM it still recognises/, 'Delete'],
    ])('%s once what happens has been said', async (_what, about, ask, text, confirm) => {
      show(about)
      fireEvent.click(button(ask))
      const dialog = within(await screen.findByRole('dialog'))
      expect(dialog.getByText(text)).toBeTruthy()
      expect(sent()).toEqual([])
      fireEvent.click(dialog.getByRole('button', { name: confirm }))
      await waitFor(() => expect(sent()).toEqual([['DELETE', '/api/v1/vdi/template-builds/b1', undefined]]))
      await waitFor(() => expect(mutate).toHaveBeenCalled())
    })

    it('does not offer it for a template that a pool uses, and says why', async () => {
      const { unmount } = show(template())
      expect(button('Remove from the list').disabled).toBe(true)
      expect(sheet().getByLabelText(/A pool uses this template/)).toBeTruthy()
      unmount()
      inTable()
      show(template())
      fireEvent.click(row().getByRole('button', { name: 'Actions for win11-rdp' }))
      expect((await screen.findByRole('menuitem', { name: 'Remove from the list' })).getAttribute('aria-disabled')).toBe('true')
      expect(screen.getByLabelText(/A pool uses this template/)).toBeTruthy()
    })

    it('says that a pool was made from it meanwhile', async () => {
      refuse('template_in_use')
      show(template({ pools: [] }))
      fireEvent.click(button('Remove from the list'))
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove from the list' }))
      expect(await screen.findByText(/A pool uses this template/)).toBeTruthy()
    })
  })

  describe('changes', () => {
    const open = async (about = template({ note: 'Office' })) => {
      const page = show(about)
      fireEvent.click(button('Edit'))
      return { dialog: within(await screen.findByRole('dialog', { name: 'Edit win11-rdp' })), page }
    }
    type Dialog = Awaited<ReturnType<typeof open>>['dialog']
    const field = (d: Dialog, name: string) => d.getByLabelText(name) as HTMLInputElement
    const type = (d: Dialog, name: string, value: string) => fireEvent.change(field(d, name), { target: { value } })
    const save = (d: Dialog) => d.getByRole('button', { name: 'Save' }) as HTMLButtonElement

    it('sends what changed and nothing else, then reads the list again', async () => {
      const { dialog: d } = await open()
      expect(['Template name', 'Note', 'CPU (vCPU)', 'Memory (GB)'].map(n => field(d, n).value)).toEqual(['win11-rdp', 'Office', '4', '8'])
      expect(d.getByText('Desktops that already exist keep their CPU and memory.')).toBeTruthy()
      expect(save(d).disabled).toBe(true)
      type(d, 'Memory (GB)', '1,5')
      type(d, 'Note', '')
      fireEvent.click(save(d))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(sent()).toEqual([['PATCH', '/api/v1/vdi/template-builds/b1', { note: '', memoryMb: 1536 }]])
      expect(mutate).toHaveBeenCalled()
    })

    it.each([['Template name', 'win 11'], ['Template name', ''], ['CPU (vCPU)', '0'], ['CPU (vCPU)', '1.5'], ['CPU (vCPU)', ''], ['Memory (GB)', '0.4'], ['Memory (GB)', 'much'], ['Memory (GB)', '1025']])('does not send %s as %j', async (name, value) => {
      const { dialog: d } = await open()
      type(d, name, value)
      expect(field(d, name).getAttribute('aria-invalid')).toBe('true')
      expect(save(d).disabled).toBe(true)
    })

    it('leaves only the note to change where the VM cannot be seen', async () => {
      const { dialog: d } = await open(template({ presence: 'unknown', cpu: null, memory: null }))
      expect(['Template name', 'Note', 'CPU (vCPU)', 'Memory (GB)'].map(n => field(d, n).disabled)).toEqual([true, false, true, true])
      type(d, 'Note', 'Sage')
      fireEvent.click(save(d))
      await waitFor(() => expect(sent()).toEqual([['PATCH', '/api/v1/vdi/template-builds/b1', { note: 'Sage' }]]))
    })

    it('keeps what is typed while the list is read again', async () => {
      const { dialog: d, page } = await open()
      type(d, 'Note', 'typed')
      answers[TEMPLATES] = { data: [template({ note: 'from elsewhere', memory: 4 * GIB })] }
      page.rerender(<TemplatesPage />)
      expect([field(d, 'Note').value, field(d, 'Memory (GB)').value]).toEqual(['typed', '8'])
    })

    it.each([
      ['template_changed', {}, /another VM has its number/], ['template_not_ready', {}, /not ready yet/], ['template_edit_forbidden', {}, /not allowed to configure/],
      ['template_edit_conflict', {}, /changed in Proxmox meanwhile/], ['template_edit_refused', {}, /Proxmox refused the change/], ['template_numa_layout', {}, /between NUMA nodes by hand/], ['name_taken', {}, /A VM or a preparation already/],
      ['quota_exceeded', { violations: ['RAM: 9216 / 8192 MB'] }, /RAM: 9216/],
    ])('says why it was refused, and stays open: %s', async (code, more, text) => {
      refuse(code, more)
      const { dialog: d } = await open()
      type(d, 'CPU (vCPU)', '6')
      fireEvent.click(save(d))
      const alert = await d.findByRole('alert')
      expect(alert.textContent).toMatch(text)
      expect(alert.textContent).not.toContain(code)
      type(d, 'CPU (vCPU)', '5')
      expect(d.queryByRole('alert')).toBeNull()
    })
  })

  describe('makes a pool', () => {
    const offers = (...templates: unknown[]) => { answers[OPTIONS] = { data: { connections: [{ id: 'c1', name: 'PVE-PROD' }], vdcs: [], templates, allowedNetworks: ['10.0.0.0/24'], domains: [{ id: 'd1', name: 'corp' }] } } }
    const OTHER = { connectionId: 'c1', vdcId: null, vmid: 700, node: 'pve1', name: 'another', os: { type: 'windows', name: 'Windows' } }
    const MINE = { ...OTHER, vmid: 900, name: 'win11-rdp' }
    const open = async (about = template()) => {
      const page = show(about)
      fireEvent.click(button('Create a pool'))
      return { dialog: within(await screen.findByRole('dialog')), page }
    }

    it('from that very template, and shows it once it is made with what the server says of it', async () => {
      offers(OTHER, MINE)
      fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ data: { id: 'p9', warnings: ['overlaps_portal_sources'] } }), { status: 201 }))
      const { dialog } = await open()
      expect(mutate).toHaveBeenCalled()
      expect(dialog.getByRole('combobox', { name: 'Template' }).textContent).toContain('win11-rdp')
      fireEvent.change(dialog.getByLabelText('Name'), { target: { value: 'sales' } })
      mutate.mockClear()
      fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(sent()).toEqual([['POST', '/api/v1/vdi/pools', expect.objectContaining({ type: 'persistent', name: 'sales', connectionId: 'c1', vdcId: null, templateVmid: 900, templateNode: 'pve1' })]])
      expect(mutate).toHaveBeenCalled()
      expect(screen.getByText(/overlap/)).toBeTruthy()
    })

    it('never takes another template while its own is not in the choices yet', async () => {
      offers(OTHER)
      const { dialog, page } = await open()
      fireEvent.change(dialog.getByLabelText('Name'), { target: { value: 'sales' } })
      expect(dialog.getByRole('combobox', { name: 'Template' }).textContent).not.toContain('another')
      expect((dialog.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
      // Read again without it: still no other, and what is missing is said.
      expect(dialog.getByText('Template not found')).toBeTruthy()
      offers(OTHER, MINE)
      page.rerender(<TemplatesPage />)
      expect(dialog.getByRole('combobox', { name: 'Template' }).textContent).toContain('win11-rdp')
      expect((dialog.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
    })

    it.each([['windows_server', 'Applications'], ['windows', 'Desktops'], ['linux', 'Desktops']])('of the kind that %s is made for: %s', async (system, kind) => {
      offers(MINE)
      const { dialog } = await open(template({ system }))
      expect(dialog.getByRole('button', { name: kind }).getAttribute('aria-pressed')).toBe('true')
    })

    it('in the vDC of its template', async () => {
      offers()
      answers[OPTIONS] = { data: { connections: [], vdcs: ['v1', 'v2'].map(id => ({ id, name: id, connectionId: 'c1', networks: ['10.0.0.0/24'], proposedNetworks: [] })), templates: [{ ...OTHER, vdcId: 'v1' }, { ...MINE, vdcId: 'v2' }] } }
      const { dialog } = await open(template({ vdcId: 'v2', location: 'v2' }))
      expect(['vDC', 'Template'].map(name => dialog.getByRole('combobox', { name }).textContent)).toEqual(['v2', 'win11-rdp · #900 · pve1'])
    })

    it('says why it was refused', async () => {
      offers(MINE)
      refuse('name_taken')
      const { dialog } = await open()
      fireEvent.change(dialog.getByLabelText('Name'), { target: { value: 'sales' } })
      fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
      expect((await dialog.findByRole('alert')).textContent).toMatch(/A pool already/)
    })
  })

  it('says that there is no template, or that they could not be loaded', () => {
    const { unmount } = show()
    expect(screen.getByText('No template yet')).toBeTruthy()
    unmount()
    delete answers[TEMPLATES]
    failing.add(TEMPLATES)
    renderWithProviders(<TemplatesPage />)
    expect(within(screen.getByTestId('vdi-templates')).getByRole('alert')).toBeTruthy()
  })

  it('shows from the other tabs that a preparation failed', () => {
    access.query = ''
    show(building({ step: 'error', error: 'build_sysprep_failed' }))
    expect(screen.getByTestId('catalog')).toBeTruthy()
    expect(within(screen.getByRole('tab', { name: /VDI/ })).getByRole('img', { name: 'Failed' })).toBeTruthy()
  })
})

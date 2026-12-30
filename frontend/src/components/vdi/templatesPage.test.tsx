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
const intervals: Record<string, unknown> = {}
const mutate = vi.fn(async () => undefined)
vi.mock('@/hooks/useSWRFetch', () => ({
  useSWRFetch: (url: string | null, options?: { refreshInterval?: unknown }) => {
    if (url) urls.add(url)
    if (url) intervals[url] = options?.refreshInterval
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
const BUILD = { id: 'b1', version: 1, finishedAt: null as string | null, connectionId: 'c1', vdcId: null, sourceVmid: 125, sourceNode: 'pve1', vmid: 900, node: 'pve1', name: 'win11-rdp', note: null, system: 'windows', step: 'sysprep', stepAt: '', error: null, errorDetail: null, createdAt: '' }
/** One that is ready, as the server lists it. */
const READY = { ...BUILD, step: 'done', finishedAt: '2026-11-03T10:00:00Z', presence: 'there', desktops: 3, servers: 1 }
const pool = (over: Record<string, unknown> = {}) => ({ id: 'p1', name: 'sales', type: 'persistent', total: 2, maxSize: 5, enabled: true, version: 1, older: 0, free: [900] as Array<number | null>, held: 1, sessions: 0, update: null as unknown, ...over })
const OFFICE = pool({ id: 'p2', name: 'office', type: 'apps', total: 1, maxSize: 1, enabled: false, free: [], held: 0 })
const template = (over: Record<string, unknown> = {}) => ({
  key: 'b1', templateId: 't1', version: 1 as number | null, build: READY as Record<string, unknown> | null, versions: [READY] as Array<Record<string, unknown>>, systemName: null as string | null, connectionId: 'c1', vdcId: null, location: 'PVE-PROD', vmid: 900, node: 'pve1', name: 'win11-rdp', note: null as string | null, system: 'windows',
  cpu: 4, memory: 8 * GIB, presence: 'there', source: { vmid: 125, name: 'win11-src', node: 'pve1', power: 'stopped' },
  pools: [pool(), OFFICE], ...over,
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
  const building = (over: Record<string, unknown>) => {
    const build = { ...BUILD, presence: 'unknown', desktops: 0, ...over }
    return template({ presence: 'unknown', version: null, build, versions: [build], pools: [] })
  }
  /** Made by hand. */
  const byHand = (over: Record<string, unknown> = {}) => template({ key: 'c1:28600', templateId: null, version: null, build: null, versions: [], source: null, pools: [], ...over })
  const cells = (testId: string) => within(screen.getByTestId(testId)).getAllByRole('cell').map(c => c.textContent)
  const button = (name: string, key?: string) => sheet(key).getByRole('button', { name }) as HTMLButtonElement
  const buttons = (key?: string) => sheet(key).queryAllByRole('button').map(b => b.textContent)
  const sent = () => fetchSpy.mock.calls.map(([url, init]) => [init.method, url, init.body && JSON.parse(init.body)])
  const refuse = (error: string, more = {}, status = 409) => fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ error, ...more }), { status }))

  it('shows a prepared template with its source, its figures and its pools', () => {
    show(template({ note: 'Office 2024' }))
    expect(screen.getByRole('heading', { name: 'win11-rdp' })).toBeTruthy()
    expect(sheet().getByText('Office 2024')).toBeTruthy()
    expect(sheet().getAllByRole('definition').map(d => d.textContent)).toEqual(['4 vCPU', '8 GB', 'win11-src #125', 'pve1', 'PVE-PROD'])
    expect(cells('vdi-template-pool-p1')).toEqual(['sales', '2 desktops', 'Version 1', 'Active', 'Change version'])
    expect(cells('vdi-template-pool-p2')).toEqual(['office', '1 server', 'Version 1', 'Disabled', 'Change version'])
    expect(buttons().slice(0, 3)).toEqual(['Delete', 'Edit', 'Create a pool'])
  })

  it('shows one made by hand, which only makes pools', () => {
    show(byHand({ pools: [pool({ version: null })] }))
    // Without a note, its system is under its name.
    expect(sheet('c1:28600').getByRole('heading', { level: 2 }).nextSibling?.textContent).toBe('Windows')
    expect(sheet('c1:28600').queryByText('Source VM')).toBeNull()
    expect(cells('vdi-template-pool-p1')).toEqual(['sales', 'Desktops', '2 desktops', 'Active'])
    expect(sheet('c1:28600').queryByText('Versions')).toBeNull()
    expect(buttons('c1:28600')).toEqual(['Create a pool'])
  })

  it.each([
    ['copy', 'Copying, or waiting for another copy'], ['boot', 'Reading the system'], ['sysprep', 'Generalising'], ['wait_off', 'Generalisation in progress'],
    ['stop', 'Shutting the copy down'], ['convert', 'Converting to a template'], ['deleting', 'Deleting the copy'], ['some_future_step', 'In progress'],
  ])('says the step %s in the sheet, the list and the table', (step, text) => {
    const { unmount } = show(building({ step }))
    expect(sheet().getByText(text)).toBeTruthy()
    expect(within(screen.getByRole('list')).getByRole('progressbar', { name: text })).toBeTruthy()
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
    show(template({ system: 'windows_server' }), byHand({ name: 'debian', system: null }))
    expect(row().getAllByRole('cell').slice(0, 7).map(c => c.textContent)).toEqual(['win11-rdp', 'Windows Server', '1', '4 vCPU, 8 GB', 'sales, office', 'win11-src#125', ''])
    expect(row('c1:28600').getAllByRole('cell').slice(1, 7).map(c => c.textContent)).toEqual(['-', '-', '4 vCPU, 8 GB', '-', '-', ''])
    fireEvent.click(row().getByRole('button', { name: 'Actions for win11-rdp' }))
    expect((await screen.findAllByRole('menuitem')).map(i => i.textContent)).toEqual(['Create a pool', 'Edit', 'Delete'])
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
      ['a finished one, with all its versions', template({ pools: [], versions: [{ ...READY, desktops: 0, servers: 0 }] }), 'Delete', /destroyed in Proxmox with all its versions.*cannot be undone/, 'Delete'],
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
      await waitFor(() => expect(sent()).toEqual([['DELETE', '/api/v1/vdi/templates/t1', undefined]]))
      await waitFor(() => expect(mutate).toHaveBeenCalled())
    })

    it('does not offer it for a template that a pool uses, and says why', async () => {
      const { unmount } = show(template())
      expect(button('Delete').disabled).toBe(true)
      expect(sheet().getByLabelText(/A pool or a desktop uses this template/)).toBeTruthy()
      unmount()
      // No pool clones it now, and desktops still come from it.
      const other = show(template({ pools: [] }))
      expect(button('Delete').disabled).toBe(true)
      other.unmount()
      inTable()
      show(template())
      fireEvent.click(row().getByRole('button', { name: 'Actions for win11-rdp' }))
      expect((await screen.findByRole('menuitem', { name: 'Delete' })).getAttribute('aria-disabled')).toBe('true')
      expect(screen.getByLabelText(/A pool or a desktop uses this template/)).toBeTruthy()
    })

    it('says that a pool was made from it meanwhile', async () => {
      refuse('template_in_use')
      show(template({ pools: [], versions: [{ ...READY, desktops: 0, servers: 0 }] }))
      fireEvent.click(button('Delete'))
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
      expect(await screen.findByText(/A pool or a desktop uses this template/)).toBeTruthy()
    })
  })

  describe('versions', () => {
    const V1 = { ...READY, id: 'b1', note: 'First', desktops: 2, servers: 0 }
    const V2 = { ...READY, id: 'b2', vmid: 901, version: 2, note: 'Office 2024', finishedAt: '2026-12-15T10:00:00Z', desktops: 1, servers: 0 }
    /** Two versions, `sales` left on the first. */
    const twoVersions = (over: Record<string, unknown> = {}) => template({ version: 2, build: V2, versions: [V2, V1], systemName: 'Windows 11', pools: [pool(), pool({ id: 'p2', name: 'board', version: 2 })], ...over })
    const updating = (update: Record<string, unknown>) => twoVersions({
      pools: [pool({ update: { id: 'u1', state: 'running', version: 2, fromVersion: 1, startAt: '2020-01-01T00:00:00Z', sessions: 'wait', keepOpen: 0, total: 4, done: 1, waitsFor: 0, error: null, ...update } })],
    })
    const state = () => cells('vdi-template-pool-p1')[3]
    const remove = (n: number) => button(`Delete version ${n} of win11-rdp`)

    it('are listed with their date, their note and what uses them, the newest first', () => {
      show(twoVersions({ pools: [pool(), pool({ id: 'p2', name: 'board', version: 2 })], versions: [{ ...V2, desktops: 0 }, V1] }))
      const day = (iso: string) => new Date(iso).toLocaleDateString('en')
      expect(cells('vdi-version-b2')).toEqual(['Version 2', day(V2.finishedAt), 'Office 2024', 'board', ''])
      expect(cells('vdi-version-b1')).toEqual(['Version 1', day(V1.finishedAt!), 'First', '2 desktops', ''])
      expect(sheet().getByRole('heading', { level: 2 }).nextSibling?.textContent).toBe('Windows 11')
      expect([remove(2).disabled, remove(1).disabled]).toEqual([true, true])
    })

    it('say which pools are behind, in the sheet, the list and the table', () => {
      const { unmount } = show(twoVersions())
      expect(cells('vdi-template-pool-p1').slice(2)).toEqual(['Version 1', 'Active', 'Update'])
      expect(cells('vdi-template-pool-p2').slice(2)).toEqual(['Version 2', 'Active', 'Change version'])
      expect(within(screen.getByRole('list')).getByRole('img', { name: '1 pool to update' })).toBeTruthy()
      unmount()
      inTable()
      show(twoVersions())
      expect(row().getByRole('img', { name: '1 pool to update' })).toBeTruthy()
    })

    it('count a pool that an update given up left halfway, and offer the end of it', async () => {
      show(twoVersions({ pools: [pool({ version: 2, older: 1, free: [900, 901] })] }))
      fireEvent.click(button('Update pool sales'))
      const d = within(await screen.findByRole('dialog', { name: 'Update pool sales' }))
      expect(d.getByRole('combobox', { name: 'Version' }).textContent).toContain('Version 2')
      // The one that has it already stays.
      expect(d.getByText(/1 free desktop: recreated/)).toBeTruthy()
    })

    it.each([
      ['planned', { state: 'scheduled', startAt: '2099-01-04T22:00:00Z' }, /^Planned for /],
      ['asked for and not begun', { state: 'scheduled' }, 'Starting'], ['begun and not counted yet', { total: 0, done: 0 }, 'Starting'],
      ['under way', {}, '1 of 4'], ['waiting for people', { waitsFor: 2 }, '1 of 4, waiting for 2 sessions'],
    ])('say what the update of a pool is at: %s', (_what, update, text) => {
      show(updating(update))
      expect(state()).toMatch(text)
      expect(buttons()).toContain('Cancel')
      // Something turns, and the page follows closely, from the moment it goes on.
      const begun = !_what.startsWith('planned')
      expect(!!screen.getByTestId('vdi-template-pool-p1').querySelector('.MuiCircularProgress-indeterminate')).toBe(begun)
      expect(intervals['/api/v1/vdi/templates']).toBe(begun ? 5_000 : 30_000)
      expect(screen.queryByRole('img', { name: /to update/ })).toBeNull()
    })

    it('follow closely a version being prepared, no longer one that is ready or failed', () => {
      const every = (build: Record<string, unknown>) => {
        const { unmount } = show(building(build))
        unmount()
        return intervals['/api/v1/vdi/templates']
      }
      expect([every({ step: 'copy' }), every({ step: 'done' }), every({ step: 'error', error: 'build_sysprep_failed' })]).toEqual([5_000, 30_000, 30_000])
    })

    it('say why an update stopped, and offer it again', () => {
      show(updating({ state: 'stopped', error: 'rdp_boot_failed' }))
      expect(state()).toBe('Stopped, 1 of 4')
      expect(screen.getByTestId('vdi-update-stopped-p1').textContent).toMatch(/sales.*did not start.*free/)
      expect(button('Update pool sales').disabled).toBe(false)
    })

    it('prepare the next one from the source of the last, with what the template has', async () => {
      answers['/api/v1/vms?connId=c1'] = { data: { vms: [{ connId: 'c1', vmid: '125', node: 'pve1', name: 'win11-src', type: 'qemu', status: 'stopped', template: false, ostype: 'win11' }] } }
      // Shown as 1.95 GB, and sent as it is.
      show(twoVersions({ memory: 2000 * 1024 ** 2 }))
      fireEvent.click(button('New version'))
      const d = within(await screen.findByRole('dialog', { name: 'New version of win11-rdp' }))
      expect((d.getByRole('combobox', { name: 'Source VM' }) as HTMLInputElement).value).toContain('win11-src')
      fireEvent.change(d.getByLabelText('Note'), { target: { value: ' Sage ' } })
      fireEvent.change(d.getByLabelText('CPU (vCPU)'), { target: { value: '' } })
      fireEvent.click(d.getByRole('button', { name: 'Prepare version 3' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(sent()).toEqual([['POST', '/api/v1/vdi/templates/t1/versions', { sourceVmid: 125, sourceNode: 'pve1', note: 'Sage', memoryMb: 2000 }]])
    })

    it.each([['running', 'stopped', '0'], ['stopped', 'running', '4'], ['missing', 'absent', '4']])('is not prepared from a source that is %s, nor with a wrong size', async (_what, status, cores) => {
      answers['/api/v1/vms?connId=c1'] = { data: { vms: status === 'absent' ? [] : [{ connId: 'c1', vmid: '125', node: 'pve1', name: 'win11-src', type: 'qemu', status, template: false }] } }
      show(twoVersions())
      fireEvent.click(button('New version'))
      const d = within(await screen.findByRole('dialog'))
      fireEvent.change(d.getByLabelText('CPU (vCPU)'), { target: { value: cores } })
      expect((d.getByRole('button', { name: 'Prepare version 3' }) as HTMLButtonElement).disabled).toBe(true)
    })

    it('say why the next one was refused', async () => {
      answers['/api/v1/vms?connId=c1'] = { data: { vms: [{ connId: 'c1', vmid: '125', node: 'pve1', name: 'win11-src', type: 'qemu', status: 'stopped', template: false }] } }
      refuse('version_other_system')
      show(twoVersions())
      fireEvent.click(button('New version'))
      const d = within(await screen.findByRole('dialog'))
      fireEvent.click(d.getByRole('button', { name: 'Prepare version 3' }))
      expect((await d.findByRole('alert')).textContent).toMatch(/does not have the system of the template/)
    })

    it('show the one being prepared, which holds back the next and leaves the template as it is', async () => {
      const V3 = { ...BUILD, id: 'b3', version: 3, presence: 'unknown', desktops: 0, step: 'sysprep' }
      show(twoVersions({ build: V3, versions: [V3, V2, V1] }))
      expect(cells('vdi-version-b3')).toEqual(['Version 3', '-', 'Generalising', '-', ''])
      expect(sheet().getAllByRole('definition')).toHaveLength(5)
      expect(button('New version').disabled).toBe(true)
      expect([button('Edit').disabled, button('Create a pool').disabled]).toEqual([false, false])
      fireEvent.click(remove(3))
      const d = within(await screen.findByRole('dialog', { name: 'Delete version 3 of win11-rdp' }))
      expect(d.getByText(/The copy is destroyed/)).toBeTruthy()
      fireEvent.click(d.getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(sent()).toEqual([['DELETE', '/api/v1/vdi/template-builds/b3', undefined]]))
    })

    it('say that the VM is gone already, without the number that another may have', async () => {
      show(twoVersions({ versions: [V2, { ...V1, presence: 'gone', desktops: 0 }], pools: [pool({ version: 2 })] }))
      fireEvent.click(remove(1))
      expect(within(await screen.findByRole('dialog')).getByText('Its VM is no longer in Proxmox: only the version is removed. This cannot be undone.')).toBeTruthy()
    })

    it('are deleted when nothing uses them, and not the only one', async () => {
      const { unmount } = show(twoVersions({ versions: [V2, { ...V1, name: 'win11-v1', desktops: 0 }], pools: [pool({ version: 2 })] }))
      expect(remove(2).disabled).toBe(true)
      fireEvent.click(remove(1))
      const d = within(await screen.findByRole('dialog'))
      expect(d.getByText('Its VM win11-v1 (#900) is destroyed in Proxmox. The other versions and the source VM are not touched. This cannot be undone.')).toBeTruthy()
      fireEvent.click(d.getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(sent()).toEqual([['DELETE', '/api/v1/vdi/template-builds/b1', undefined]]))
      unmount()
      show(template({ pools: [], versions: [{ ...READY, desktops: 0, servers: 0 }] }))
      expect(remove(1).disabled).toBe(true)
      expect(sheet().getByTitle(/the only version/)).toBeTruthy()
    })

    it('count servers and desktops apart', () => {
      show(twoVersions({ versions: [{ ...V2, desktops: 2, servers: 2 }, { ...V1, desktops: 3, servers: 1 }], pools: [pool(), OFFICE] }))
      const used = (id: string) => screen.getByTestId(`vdi-version-${id}`).children[3].textContent
      expect([used('b2'), used('b1')]).toEqual(['2 servers', '1 server, 2 desktops'])
    })

    it('keep the one that the update of a pool leads to', () => {
      show(updating({ state: 'scheduled', startAt: '2099-01-04T22:00:00Z' }))
      expect(remove(2).disabled).toBe(true)
    })

    it('say no more of a deletion once what refused it is gone', () => {
      const refused = { ...V1, error: 'template_in_use' }
      const { unmount } = show(twoVersions({ versions: [V2, refused] }))
      expect(screen.getByTestId('vdi-build-failure-b1')).toBeTruthy()
      unmount()
      show(twoVersions({ versions: [V2, { ...refused, desktops: 0 }], pools: [] }))
      expect(screen.queryByTestId('vdi-build-failure-b1')).toBeNull()
    })

    it('say which one Proxmox refused to destroy', () => {
      show(twoVersions({ versions: [V2, { ...V1, error: 'template_delete_refused' }] }))
      expect(screen.getByTestId('vdi-build-failure-b1').textContent).toMatch(/refused to destroy this version/)
      expect(within(screen.getByRole('list')).queryByRole('img', { name: 'Failed' })).toBeNull()
    })

    describe('given to a pool', () => {
      const APPS = pool({ id: 'p1', name: 'office', type: 'apps', total: 3, maxSize: 3, free: [], held: 0, sessions: 14 })
      const open = async (about: Record<string, unknown>, name: string) => {
        show(twoVersions({ pools: [about] }))
        fireEvent.click(button(name))
        return within(await screen.findByRole('dialog', { name }))
      }
      const go = (d: ReturnType<typeof within>, name = 'Update') => d.getByRole('button', { name }) as HTMLButtonElement

      it('of desktops, saying what stays and what is made again', async () => {
        const d = await open(pool({ held: 4, free: [900] }), 'Update pool sales')
        expect(d.getByText(/4 assigned desktops: unchanged, with the files of their users\. 1 free desktop: recreated\. The next desktops use this version\./)).toBeTruthy()
        expect(d.queryByText(/Open sessions/)).toBeNull()
        fireEvent.click(go(d))
        await waitFor(() => expect(sent()).toEqual([['POST', '/api/v1/vdi/pools/p1/update', { buildId: 'b2', startAt: null, locale: 'en' }]]))
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      })

      it('of applications, with what becomes of the sessions and how many servers stay open', async () => {
        const d = await open(APPS, 'Update pool office')
        expect(d.getByText('Open sessions (14)')).toBeTruthy()
        const keep = d.getByLabelText('Servers to keep open') as HTMLInputElement
        expect(keep.value).toBe('2')
        for (const wrong of ['3', '-1', '1.5', '', 'all']) {
          fireEvent.change(keep, { target: { value: wrong } })
          expect(go(d).disabled).toBe(true)
        }
        fireEvent.change(keep, { target: { value: '1' } })
        fireEvent.click(d.getByRole('radio', { name: /Warn, then close/ }))
        fireEvent.click(go(d))
        await waitFor(() => expect(sent()).toEqual([['POST', '/api/v1/vdi/pools/p1/update', { buildId: 'b2', startAt: null, sessions: 'close', keepOpen: 1, locale: 'en' }]]))
      })

      it('of one server, whose applications are away meanwhile', async () => {
        const d = await open({ ...APPS, maxSize: 1, total: 1 }, 'Update pool office')
        expect(d.getByText(/only one server/)).toBeTruthy()
        expect(d.queryByLabelText('Servers to keep open')).toBeNull()
        fireEvent.click(go(d))
        await waitFor(() => expect(sent()[0][2]).toEqual({ buildId: 'b2', startAt: null, sessions: 'wait', keepOpen: 0, locale: 'en' }))
      })

      it('on a date to come only', async () => {
        const d = await open(pool(), 'Update pool sales')
        fireEvent.click(d.getByRole('radio', { name: 'On a date' }))
        const date = d.getByLabelText('Date and time') as HTMLInputElement
        // The next evening.
        expect(date.value).toMatch(/T22:00$/)
        expect(new Date(date.value).getTime()).toBeGreaterThan(Date.now())
        for (const wrong of ['2020-01-01T22:00', '']) {
          fireEvent.change(date, { target: { value: wrong } })
          expect(go(d).disabled).toBe(true)
        }
        fireEvent.change(date, { target: { value: '2098-01-04T22:00' } })
        fireEvent.click(go(d))
        await waitFor(() => expect(sent()[0][2].startAt).toBe(new Date('2098-01-04T22:00').toISOString()))
      })

      it('back to an older one', async () => {
        const d = await open(pool({ version: 2 }), 'Change the version of pool sales')
        expect(d.getByRole('combobox', { name: 'Version' }).textContent).toContain('Version 1')
        fireEvent.click(go(d, 'Change version'))
        await waitFor(() => expect(sent()[0][2].buildId).toBe('b1'))
      })

      it('says why it was refused, and stays open', async () => {
        refuse('update_exists')
        const d = await open(pool(), 'Update pool sales')
        fireEvent.click(go(d))
        expect((await d.findByRole('alert')).textContent).toMatch(/already planned or in progress/)
      })

      it('is given up at once before it begins, after a question once it has', async () => {
        const { unmount } = show(updating({ state: 'scheduled', startAt: '2099-01-04T22:00:00Z' }))
        fireEvent.click(button('Cancel the update of sales'))
        await waitFor(() => expect(sent()).toEqual([['DELETE', '/api/v1/vdi/pools/p1/update', undefined]]))
        unmount()
        fetchSpy.mockClear()
        show(updating({}))
        fireEvent.click(button('Cancel the update of sales'))
        const d = within(await screen.findByRole('dialog'))
        expect(d.getByText(/The rest keeps the old one/)).toBeTruthy()
        expect(sent()).toEqual([])
        fireEvent.click(d.getByRole('button', { name: 'Cancel the update' }))
        await waitFor(() => expect(sent()).toEqual([['DELETE', '/api/v1/vdi/pools/p1/update', undefined]]))
      })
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
      expect(sent()).toEqual([['PATCH', '/api/v1/vdi/templates/t1', { note: '', memoryMb: 1536 }]])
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
      await waitFor(() => expect(sent()).toEqual([['PATCH', '/api/v1/vdi/templates/t1', { note: 'Sage' }]]))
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

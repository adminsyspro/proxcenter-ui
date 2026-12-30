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

const BUILDS = '/api/v1/vdi/template-builds'
const BUILD = { id: 'b1', connectionId: 'c1', vdcId: null, sourceVmid: 125, sourceNode: 'pve1', vmid: 900, node: 'pve1', name: 'win11-rdp', system: 'windows', step: 'sysprep', stepAt: '', error: null, errorDetail: null, createdAt: '' }
const tabs = () => screen.getAllByRole('tab').map(tab => tab.textContent)

let fetchSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  for (const k of Object.keys(answers)) delete answers[k]
  failing.clear()
  urls.clear()
  Object.assign(access, { held: ['automation.view', 'vm.create', 'vdi.manage'], whole: true, licensed: true, loading: false, licenseLoading: false, query: '' })
  answers[BUILDS] = { data: [BUILD] }
  answers['/api/v1/vdi/options'] = { data: { connections: [{ id: 'c1', name: 'PVE-PROD' }], vdcs: [], templates: [] } }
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
    expect(screen.getByTestId('vdi-build-b1')).toBeTruthy()
  })

  it('opens from the form of a pool', () => {
    access.query = 'tab=vdi'
    renderWithProviders(<TemplatesPage />)
    expect(screen.getByTestId('vdi-build-b1')).toBeTruthy()
  })
})

describe('the VDI tab', () => {
  beforeEach(() => { access.query = 'tab=vdi' })

  it('opens the form that prepares a template', async () => {
    renderWithProviders(<TemplatesPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Prepare a template' }))
    expect(within(await screen.findByRole('dialog')).getByRole('combobox', { name: 'Source VM' })).toBeTruthy()
  })

  it('has its button on the row of the tabs, for that tab alone', () => {
    access.query = ''
    renderWithProviders(<TemplatesPage />)
    expect(screen.queryByRole('button', { name: 'Prepare a template' })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'VDI' }))
    const button = screen.getByRole('button', { name: 'Prepare a template' })
    expect(within(screen.getByTestId('vdi-templates')).queryByRole('button', { name: 'Prepare a template' })).toBeNull()
    expect(button.parentElement?.contains(screen.getByRole('tablist'))).toBe(true)
    fireEvent.click(screen.getAllByRole('tab')[0])
    expect(screen.getByTestId('catalog')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Prepare a template' })).toBeNull()
  })

  it('does not open the form again by itself when the right comes back', async () => {
    const { rerender } = renderWithProviders(<TemplatesPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Prepare a template' }))
    await screen.findByRole('dialog')
    access.licensed = false
    rerender(<TemplatesPage />)
    expect(screen.queryByTestId('vdi-templates')).toBeNull()
    access.licensed = true
    rerender(<TemplatesPage />)
    expect(screen.getByTestId('vdi-templates')).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: 'Source VM' })).toBeNull()
  })

  it('deletes a preparation after the confirmation', async () => {
    renderWithProviders(<TemplatesPage />)
    fireEvent.click(within(screen.getByTestId('vdi-build-b1')).getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith(`${BUILDS}/b1`, expect.objectContaining({ method: 'DELETE' })))
  })

  it('says why a template cannot be forgotten while a pool uses it', async () => {
    answers[BUILDS] = { data: [{ ...BUILD, step: 'done' }] }
    fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ error: 'template_in_use' }), { status: 409 }))
    renderWithProviders(<TemplatesPage />)
    fireEvent.click(within(screen.getByTestId('vdi-build-b1')).getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove from the list' }))
    expect(await screen.findByText(/A pool uses this template/)).toBeTruthy()
  })

  it('says that there is no preparation, or that they could not be loaded', () => {
    answers[BUILDS] = { data: [] }
    const { unmount } = renderWithProviders(<TemplatesPage />)
    expect(screen.getByText('No preparation yet')).toBeTruthy()
    unmount()
    delete answers[BUILDS]
    failing.add(BUILDS)
    renderWithProviders(<TemplatesPage />)
    expect(within(screen.getByTestId('vdi-templates')).getByRole('alert')).toBeTruthy()
  })

  it('shows from the other tabs that a preparation failed', () => {
    access.query = ''
    answers[BUILDS] = { data: [{ ...BUILD, step: 'error', error: 'build_sysprep_failed' }] }
    renderWithProviders(<TemplatesPage />)
    expect(screen.getByTestId('catalog')).toBeTruthy()
    expect(within(screen.getByRole('tab', { name: /VDI/ })).getByRole('img', { name: 'Failed' })).toBeTruthy()
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { renderWithProviders, screen, waitFor, within, userEvent } from '@/__tests__/setup/renderWithProviders'

const tenantState = { id: 'default', loading: false }
const hasPermissionMock = vi.fn<(p: string) => boolean>(() => true)
const showToastMock = vi.fn()

vi.mock('@/contexts/TenantContext', () => ({
  useTenant: () => ({ currentTenant: { id: tenantState.id, name: tenantState.id, slug: tenantState.id }, loading: tenantState.loading }),
}))
vi.mock('@/contexts/RBACContext', () => ({
  useRBAC: () => ({ hasPermission: (p: string) => hasPermissionMock(p), isAdmin: false, permissions: [] }),
}))
vi.mock('@/contexts/ToastContext', () => ({
  useToast: () => ({ showToast: showToastMock, success: showToastMock, error: showToastMock, warning: showToastMock, info: showToastMock }),
}))
// VendorLogo loads SVGs from /images/vendors; not what this suite is about.
vi.mock('./VendorLogo', () => ({ default: () => null }))

import ImageCatalogTab from './ImageCatalogTab'

const meta = {
  source: 'remote', catalogUpdatedAt: '2026-10-01', fetchedAt: '2026-09-05T10:00:00.000Z',
  lastCheckedAt: '2026-09-05T10:00:00.000Z', lastResult: 'updated', lastError: null,
  url: 'https://raw.githubusercontent.com/x', autoUpdate: true,
}

const baseImage = {
  slug: 'ubuntu-2404', name: 'Ubuntu 24.04 LTS', vendor: 'ubuntu', version: '24.04', arch: 'amd64', format: 'qcow2',
  downloadUrl: 'https://img.test/u.img', checksumUrl: null, defaultDiskSize: '20G', minMemory: 512, recommendedMemory: 2048,
  minCores: 1, recommendedCores: 2, ostype: 'l26', tags: ['lts'], logoIcon: 'ri-ubuntu-fill', isCustom: false, isShared: true,
}

const catalogBody = (m: typeof meta | Record<string, unknown>, imageOver: Record<string, unknown> = {}) => ({
  data: {
    images: [{ ...baseImage, ...imageOver }],
    vendors: [{ id: 'ubuntu', name: 'Ubuntu', icon: 'ri-ubuntu-fill' }],
    meta: m,
  },
})

/** Several images in one payload, each one an override of the base image. */
const multiVersionBody = (m: typeof meta | Record<string, unknown>, overrides: Record<string, unknown>[]) => {
  const images = overrides.map(o => ({ ...baseImage, ...o }))
  const vendorIds = [...new Set(images.map(i => String(i.vendor)))]

  return {
    data: {
      images,
      vendors: vendorIds.map(id => ({ id, name: id.charAt(0).toUpperCase() + id.slice(1), icon: 'ri-cloud-line' })),
      meta: m,
    },
  }
}

function stubFetch(handlers: { catalog: () => unknown; refresh?: () => unknown }) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/api/v1/templates/catalog/refresh') && init?.method === 'POST') {
      return new Response(JSON.stringify(handlers.refresh?.() ?? {}), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.endsWith('/api/v1/templates/catalog')) {
      return new Response(JSON.stringify(handlers.catalog()), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

/** The catalogue has been read, in any view. */
const shown = (name = 'Ubuntu') => screen.findAllByText(name)
const inView = (view: string) => window.localStorage.setItem('templates-view-images', view)
const inTable = () => inView('table')

beforeEach(() => {
  window.localStorage.clear()
  tenantState.id = 'default'
  tenantState.loading = false
  hasPermissionMock.mockReset().mockReturnValue(true)
  showToastMock.mockReset()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ImageCatalogTab certificate check of the nodes', () => {
  const LABEL = 'Nodes verify image servers'
  const withSettings = (m: Record<string, unknown>, status = 200) => {
    const base = stubFetch({ catalog: () => catalogBody(m) })
    const calls: { url: string; body: unknown }[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/v1/templates/catalog/settings') && init?.method === 'PUT') {
        calls.push({ url, body: JSON.parse(String(init.body)) })
        return new Response(JSON.stringify(status === 200 ? { data: {} } : { error: 'nope' }), { status, headers: { 'content-type': 'application/json' } })
      }
      return base(input, init)
    }))
    return calls
  }

  it('is on unless the provider turned it off, and saves what the provider switches', async () => {
    const calls = withSettings({ ...meta, nodeTlsVerify: true })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    const box = await screen.findByLabelText(LABEL)
    expect(box).toBeChecked()
    await userEvent.click(box)
    await waitFor(() => expect(calls).toEqual([{ url: '/api/v1/templates/catalog/settings', body: { nodeTlsVerify: false } }]))
    expect(screen.getByLabelText(LABEL)).not.toBeChecked()
  })

  it('shows the stored off state', async () => {
    withSettings({ ...meta, nodeTlsVerify: false })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    expect(await screen.findByLabelText(LABEL)).not.toBeChecked()
  })

  it('rolls the switch back and says why when the save is refused', async () => {
    withSettings({ ...meta, nodeTlsVerify: true }, 403)
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await userEvent.click(await screen.findByLabelText(LABEL))
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.stringContaining('nope'), 'error'))
    expect(screen.getByLabelText(LABEL)).toBeChecked()
  })

  it('is not offered to a tenant nor to a user without the settings right', async () => {
    tenantState.id = 'acme'
    withSettings({ ...meta, nodeTlsVerify: true })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await screen.findByRole('heading', { name: 'Ubuntu' })
    expect(screen.queryByLabelText(LABEL)).toBeNull()
  })
})

describe('ImageCatalogTab catalog status', () => {
  it('shows the catalog date and the last check for a remote catalog', async () => {
    stubFetch({ catalog: () => catalogBody(meta) })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await shown()
    // The status lives in the refresh button's tooltip, not inline.
    expect(screen.queryByText(/Catalog from 2026-10-01/)).toBeNull()
    await userEvent.hover(screen.getByRole('button', { name: /check for updates/i }))
    expect(await screen.findByText(/Catalog from 2026-10-01, checked /)).toBeTruthy()
    expect(screen.queryByTitle(/remote catalog could not be fetched/i)).toBeNull()
  })

  it('shows the fallback warning when the embedded catalog serves after an error', async () => {
    stubFetch({ catalog: () => catalogBody({ ...meta, source: 'embedded', lastResult: 'error', lastError: 'HTTP 503 from x', lastCheckedAt: '2026-09-05T10:00:00.000Z' }) })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await shown()
    expect(screen.getByLabelText(/remote catalog could not be fetched/i)).toBeTruthy()
  })

  it('warns that a refresh failed even while the stored remote catalog keeps serving', async () => {
    // source stays 'remote' once a valid catalog is stored, so keying the
    // warning on the fallback would hide every background failure.
    stubFetch({ catalog: () => catalogBody({ ...meta, lastResult: 'error', lastError: 'HTTP 503 from x' }) })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await shown()

    const warning = screen.getByLabelText(/last refresh failed/i)
    expect(warning).toBeTruthy()
    // And it does not claim the embedded catalog took over, which it did not.
    expect(screen.queryByLabelText(/catalog embedded in this release is shown/i)).toBeNull()
  })

  it('says the catalog was never checked when there is no status yet', async () => {
    stubFetch({ catalog: () => catalogBody({ ...meta, source: 'embedded', lastCheckedAt: null, lastResult: null, fetchedAt: null }) })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await shown()
    await userEvent.hover(screen.getByRole('button', { name: /check for updates/i }))
    expect(await screen.findByText(/not checked yet/)).toBeTruthy()
  })

  it('keeps the status inline for a user who cannot refresh', async () => {
    stubFetch({ catalog: () => catalogBody(meta) })
    hasPermissionMock.mockReturnValue(false)
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await shown()
    expect(screen.queryByRole('button', { name: /check for updates/i })).toBeNull()
    expect(screen.getByText(/Catalog from 2026-10-01, checked /)).toBeTruthy()
  })
})

describe('ImageCatalogTab check for updates', () => {
  it('lets the provider admin refresh and toasts the diff, then reloads the catalog', async () => {
    let calls = 0
    const fetchMock = stubFetch({
      catalog: () => { calls++; return catalogBody(meta) },
      refresh: () => ({ data: { result: 'updated', added: ['ubuntu-2610'], updated: ['fedora-43'], removed: [], error: null, meta } }),
    })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await shown()
    expect(calls).toBe(1)

    await userEvent.click(screen.getByRole('button', { name: /check for updates/i }))

    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith('Image catalog updated: 1 new, 1 changed, 0 removed', 'success'))
    await waitFor(() => expect(calls).toBe(2))
    expect(fetchMock.mock.calls.some(([u, i]) => String(u).endsWith('/catalog/refresh') && (i as RequestInit)?.method === 'POST')).toBe(true)
  })

  it('toasts "up to date" on an unchanged result and the error message on a failed one', async () => {
    let result: Record<string, unknown> = { result: 'unchanged', added: [], updated: [], removed: [], error: null, meta }
    stubFetch({ catalog: () => catalogBody(meta), refresh: () => ({ data: result }) })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await shown()

    await userEvent.click(screen.getByRole('button', { name: /check for updates/i }))
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith('The image catalog is up to date', 'info'))

    result = { result: 'error', added: [], updated: [], removed: [], error: 'HTTP 503 from x', meta }
    await userEvent.click(screen.getByRole('button', { name: /check for updates/i }))
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith('Image catalog refresh failed: HTTP 503 from x', 'error'))
  })

  it('hides the button for a tenant and for a provider user without admin.settings', async () => {
    stubFetch({ catalog: () => catalogBody(meta) })
    tenantState.id = 'acme'
    const { unmount } = renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await shown()
    expect(screen.queryByRole('button', { name: /check for updates/i })).toBeNull()
    unmount()

    tenantState.id = 'default'
    hasPermissionMock.mockReturnValue(false)
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await shown()
    expect(screen.queryByRole('button', { name: /check for updates/i })).toBeNull()
    expect(hasPermissionMock).toHaveBeenCalledWith('admin.settings')
  })
})

describe('ImageCatalogTab cards, the build of an image', () => {
  it('shows the point release and the build date resolved from the mirror', async () => {
    stubFetch({ catalog: () => catalogBody(meta, { release: '9.8', buildDate: '2026-05-25' }) })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await screen.findByRole('heading', { name: 'Ubuntu' })
    expect(screen.getByText(/qcow2 . 9\.8/)).toBeTruthy()
    // The date sits in the spec row next to cores and RAM; the wording that
    // says what it is lives in its tooltip.
    await userEvent.hover(screen.getByText(/2026/))
    expect(await screen.findByText(/Image from/)).toBeTruthy()
  })

  it('leaves the card as it was when the probe resolved nothing', async () => {
    stubFetch({ catalog: () => catalogBody(meta) })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await screen.findByRole('heading', { name: 'Ubuntu' })
    expect(screen.queryByText(/Image from/)).toBeNull()
    expect(screen.getByText(/amd64 . qcow2/)).toBeTruthy()
  })
})

describe('ImageCatalogTab cards', () => {
  it('collapses the versions of one distribution into a single card, newest preselected', async () => {
    stubFetch({ catalog: () => multiVersionBody(meta, [
      { slug: 'ubuntu-2204', name: 'Ubuntu 22.04 LTS', version: '22.04', buildDate: '2024-01-02' },
      { slug: 'ubuntu-2404', name: 'Ubuntu 24.04 LTS', version: '24.04', buildDate: '2026-08-26' },
    ]) })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)

    // The card is titled with the distribution, not with an image name.
    expect(await screen.findByRole('heading', { name: 'Ubuntu' })).toBeTruthy()
    expect(screen.queryByText('Ubuntu 22.04 LTS')).toBeNull()
    // Newest wins even though the payload lists it second.
    expect(screen.getByRole('button', { name: 'Version' }).textContent).toBe('24.04')
  })

  it('orders versions numerically rather than as text', async () => {
    stubFetch({ catalog: () => multiVersionBody(meta, [
      { slug: 'rocky-9', name: 'Rocky Linux 9', vendor: 'rocky', version: '9' },
      { slug: 'rocky-10', name: 'Rocky Linux 10', vendor: 'rocky', version: '10' },
    ]) })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await screen.findByRole('heading', { name: 'Rocky' })

    expect(screen.getByRole('button', { name: 'Version' }).textContent).toBe('10')
  })

  it('switches the card to the picked version and deploys that one', async () => {
    const onDeploy = vi.fn()
    stubFetch({ catalog: () => multiVersionBody(meta, [
      { slug: 'ubuntu-2404', name: 'Ubuntu 24.04 LTS', version: '24.04', buildDate: '2026-08-26', defaultDiskSize: '20G' },
      { slug: 'ubuntu-2204', name: 'Ubuntu 22.04 LTS', version: '22.04', buildDate: '2024-01-02', defaultDiskSize: '15G' },
    ]) })
    renderWithProviders(<ImageCatalogTab onDeploy={onDeploy} />)
    await screen.findByRole('heading', { name: 'Ubuntu' })
    expect(screen.getByText('20 GB')).toBeTruthy()

    await userEvent.click(screen.getByRole('button', { name: 'Version' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Ubuntu 22.04 LTS' }))

    // The whole card follows the selection, not just the label.
    expect(screen.getByRole('button', { name: 'Version' }).textContent).toBe('22.04')
    expect(screen.getByText('15 GB')).toBeTruthy()

    await userEvent.click(screen.getByRole('button', { name: /deploy/i }))
    expect(onDeploy).toHaveBeenCalledTimes(1)
    expect(onDeploy.mock.calls[0][0].slug).toBe('ubuntu-2204')
  })

  it('shows no picker when the distribution has a single version', async () => {
    stubFetch({ catalog: () => catalogBody(meta) })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await screen.findByRole('heading', { name: 'Ubuntu' })

    expect(screen.queryByRole('button', { name: 'Version' })).toBeNull()
  })

  it('leaves a single version selected when the search narrows the group', async () => {
    stubFetch({ catalog: () => multiVersionBody(meta, [
      { slug: 'ubuntu-2404', name: 'Ubuntu 24.04 LTS', version: '24.04' },
      { slug: 'ubuntu-2204', name: 'Ubuntu 22.04 LTS', version: '22.04' },
    ]) })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await screen.findByRole('heading', { name: 'Ubuntu' })

    await userEvent.type(screen.getByPlaceholderText(/search/i), '22.04')

    expect(await screen.findByText('22.04')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Version' })).toBeNull()
  })

  it('is what the catalogue opens on, and keeps one distribution at the choice of the reader', async () => {
    stubFetch({ catalog: () => multiVersionBody(meta, [{}, { slug: 'arch', name: 'Arch Linux', vendor: 'arch', version: 'rolling' }]) })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await screen.findByRole('heading', { name: 'Ubuntu' })
    expect(screen.getByRole('button', { name: 'Cards' }).getAttribute('aria-pressed')).toBe('true')
    const titles = () => screen.getAllByRole('heading').map(h => h.textContent)
    await userEvent.click(screen.getByRole('button', { name: 'Arch' }))
    expect(titles()).toEqual(['Arch'])
    // The table has no such choice: it leaves nothing out unsaid.
    await userEvent.click(screen.getByRole('button', { name: 'Table' }))
    expect(screen.getAllByTestId(/^image-row-/)).toHaveLength(2)
    await userEvent.click(screen.getByRole('button', { name: 'Cards' }))
    expect(titles()).toEqual(['Arch'])
    await userEvent.click(within(screen.getByRole('group', { name: 'Vendor' })).getByRole('button', { name: 'All' }))
    expect(titles()).toEqual(['Ubuntu', 'Arch'])
  })
})

describe('ImageCatalogTab image build identity', () => {
  beforeEach(() => inView('list'))

  it('shows the point release and the build date resolved from the mirror', async () => {
    stubFetch({ catalog: () => catalogBody(meta, { release: '9.8', buildDate: '2026-05-25' }) })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await shown()
    expect(screen.getByText('24.04 (9.8)')).toBeTruthy()
    // The wording that says what the date is lives in its tooltip.
    await userEvent.hover(screen.getByText(/2026/))
    expect(await screen.findByText(/Image from/)).toBeTruthy()
  })

  it('says nothing of it when the probe resolved nothing', async () => {
    stubFetch({ catalog: () => catalogBody(meta) })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await shown()
    expect(screen.queryByText(/Image from/)).toBeNull()
    expect(within(screen.getByTestId('image-version-ubuntu-2404')).getAllByRole('cell').slice(0, 3).map(c => c.textContent)).toEqual(['24.04', 'Ubuntu 24.04 LTS', '-'])
  })
})

describe('ImageCatalogTab versions', () => {
  beforeEach(() => inView('list'))

  const UBUNTU = [
    { slug: 'ubuntu-2204', name: 'Ubuntu 22.04 LTS', version: '22.04', buildDate: '2024-01-02', defaultDiskSize: '15G' },
    { slug: 'ubuntu-2404', name: 'Ubuntu 24.04 LTS', version: '24.04', buildDate: '2026-08-26' },
  ]
  const versions = () => screen.getAllByTestId(/^image-version-/).map(r => within(r).getAllByRole('cell')[0].textContent)

  it('has one entry for a distribution, as its newest version, with all of them in its sheet', async () => {
    stubFetch({ catalog: () => multiVersionBody(meta, UBUNTU) })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await shown()
    // Newest first even though the payload lists it second.
    expect(within(screen.getByRole('list')).getAllByRole('button').map(b => b.textContent)).toEqual(['Ubuntu24.04, 22.04'])
    expect(versions()).toEqual(['24.04', '22.04'])
    expect(screen.getByText('20 GB')).toBeTruthy()
  })

  it('orders versions numerically rather than as text', async () => {
    stubFetch({ catalog: () => multiVersionBody(meta, [
      { slug: 'rocky-9', name: 'Rocky Linux 9', vendor: 'rocky', version: '9' },
      { slug: 'rocky-10', name: 'Rocky Linux 10', vendor: 'rocky', version: '10' },
    ]) })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await shown('Rocky')
    expect(versions()).toEqual(['10', '9'])
  })

  it('deploys the newest one, or the one of a row', async () => {
    const onDeploy = vi.fn()
    stubFetch({ catalog: () => multiVersionBody(meta, UBUNTU) })
    renderWithProviders(<ImageCatalogTab onDeploy={onDeploy} />)
    await shown()
    await userEvent.click(screen.getByRole('button', { name: 'Deploy' }))
    await userEvent.click(screen.getByRole('button', { name: 'Deploy Ubuntu 22.04 LTS' }))
    expect(onDeploy.mock.calls.map(c => c[0].slug)).toEqual(['ubuntu-2404', 'ubuntu-2204'])
  })

  it('deploys the newest one from the table, without opening the sheet', async () => {
    const onDeploy = vi.fn()
    inTable()
    stubFetch({ catalog: () => multiVersionBody(meta, UBUNTU) })
    renderWithProviders(<ImageCatalogTab onDeploy={onDeploy} />)
    await shown()
    const row = screen.getByTestId('image-row-builtin:ubuntu')
    expect(within(row).getAllByRole('cell').slice(0, 5).map(c => c.textContent)).toEqual(['Ubuntu', '24.04 and 1 other', 'Cloud-init', '2 vCPU, 2 GB', '20 GB'])
    await userEvent.click(within(row).getByRole('button', { name: 'Deploy Ubuntu 24.04 LTS' }))
    expect(onDeploy.mock.calls.map(c => c[0].slug)).toEqual(['ubuntu-2404'])
    expect(screen.queryByRole('dialog')).toBeNull()
    await userEvent.click(within(row).getByRole('button', { name: 'Ubuntu' }))
    expect(await screen.findByRole('dialog', { name: 'Ubuntu' })).toBeTruthy()
    expect(versions()).toEqual(['24.04', '22.04'])
  })

  it.each(['cards', 'list', 'table'])('finds a version, a name or a tag, and leaves the others out: %s', async view => {
    inView(view)
    stubFetch({ catalog: () => multiVersionBody(meta, [...UBUNTU, { slug: 'arch', name: 'Arch Linux', vendor: 'arch', version: 'rolling', tags: ['bleeding'] }]) })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await shown()
    // The choice of a distribution names them all, whatever is found.
    const found = (name: string) => screen.queryAllByText(name).filter(e => !e.closest('[aria-label="Vendor"]'))
    const search = screen.getByRole('textbox', { name: /search/i })
    await userEvent.type(search, '22.04')
    expect(screen.queryAllByText(/24\.04/)).toEqual([])
    expect(screen.queryAllByText(/22\.04/).length).toBeGreaterThan(0)
    expect(found('Arch')).toEqual([])
    await userEvent.clear(search)
    await userEvent.type(search, 'bleeding')
    expect(found('Arch').length).toBeGreaterThan(0)
    expect(found('Ubuntu')).toEqual([])
    await userEvent.type(search, 'x')
    expect(screen.getByText('No images found')).toBeTruthy()
  })

  it('keeps the images installed by hand apart', async () => {
    stubFetch({ catalog: () => multiVersionBody(meta, [UBUNTU[1], { slug: 'win', name: 'Windows', vendor: 'other', version: '', format: 'iso', isCustom: true }]) })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await shown()
    const entries = () => within(screen.getByRole('list')).getAllByRole('button').map(b => b.textContent)
    await userEvent.click(screen.getByRole('button', { name: 'Manual install' }))
    expect(entries()).toEqual(['WindowsAdded image'])
    await userEvent.click(screen.getByRole('button', { name: 'Cloud-init' }))
    expect(entries()).toEqual(['Ubuntu24.04'])
  })

  it('deploys nothing for who cannot create a VM', async () => {
    stubFetch({ catalog: () => multiVersionBody(meta, UBUNTU) })
    const { unmount } = renderWithProviders(<ImageCatalogTab />)
    await shown()
    expect(screen.queryByRole('button', { name: /^Deploy/ })).toBeNull()
    unmount()
    inTable()
    renderWithProviders(<ImageCatalogTab />)
    await shown()
    expect(screen.queryByRole('button', { name: /^Deploy/ })).toBeNull()
  })
})

describe('ImageCatalogTab added images', () => {
  const GOLDEN = { slug: 'custom-golden', name: 'Golden', vendor: 'other', version: '', isCustom: true, isShared: false, ownedByCaller: true, sourceType: 'volume', volumeId: 'local:import/golden.qcow2' }
  const show = async (over: Record<string, unknown> = {}, deleted = 200) => {
    const fetchMock = stubFetch({ catalog: () => multiVersionBody(meta, [{ ...GOLDEN, ...over }]) })
    const base = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/custom-images')) return new Response(JSON.stringify({ data: [{ id: 'i1', slug: 'custom-golden', name: 'Golden' }] }), { status: 200 })
      if (init?.method === 'DELETE') return new Response('{}', { status: deleted })
      return base(input, init)
    })
    renderWithProviders(<ImageCatalogTab onDeploy={() => {}} />)
    await shown('Golden')
    return () => fetchMock.mock.calls.filter(([, i]) => i?.method === 'DELETE').map(([u]) => String(u))
  }

  it.each(['cards', 'list'])('asks before it deletes one: %s', async view => {
    inView(view)
    const deletions = await show()
    expect(screen.getByText('local:import/golden.qcow2')).toBeTruthy()
    expect(screen.queryByTestId(/^image-version-/)).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await userEvent.click(within(await screen.findByRole('dialog', { name: 'Delete Golden' })).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(deletions()).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await userEvent.click(within(await screen.findByRole('dialog', { name: 'Delete Golden' })).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(deletions()).toEqual(['/api/v1/templates/custom-images/i1']))
    expect(showToastMock).not.toHaveBeenCalled()
  })

  it('says that one could not be deleted', async () => {
    await show({}, 409)
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith('The image could not be deleted', 'error'))
  })

  it.each([
    ['its own', 'default', {}, 'Private', true],
    ['one it shares', 'default', { isShared: true }, 'All tenants', true],
    ['one of a tenant', 'default', { ownedByCaller: false, grants: { tenantIds: ['a', 'b'] } }, '2 tenants', true],
    ['its own', 'acme', {}, null, true],
    ['one of the provider', 'acme', { ownedByCaller: false }, 'From the provider', false],
    ['a shared one', 'acme', { ownedByCaller: false, isShared: true }, 'From the provider', false],
  ])('says who sees %s and lets it be changed, or not, for %s', async (_what, tenant, over, badge, mutable) => {
    tenantState.id = tenant
    for (const view of ['cards', 'list']) {
      inView(view)
      await show(over)
      expect(screen.queryByTestId('catalog-visibility-badge')?.textContent ?? null).toBe(badge)
      expect(!!screen.queryByRole('button', { name: 'Edit' })).toBe(mutable)
      expect(!!screen.queryByRole('button', { name: 'Delete' })).toBe(mutable)
      cleanup()
    }
    inTable()
    await show(over)
    expect(screen.queryByTestId('catalog-visibility-badge')?.getAttribute('aria-label') ?? null).toBe(badge)
  })
})

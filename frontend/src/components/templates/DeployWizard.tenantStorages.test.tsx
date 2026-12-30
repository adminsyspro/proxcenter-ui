import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, within } from '@testing-library/react'
import { renderWithProviders, screen, userEvent, waitFor } from '@/__tests__/setup/renderWithProviders'
import { server, http, HttpResponse } from '@/__tests__/setup/msw-server'

const tenantState = vi.hoisted(() => ({ operatingModel: undefined as string | undefined }))
vi.mock('@/contexts/TenantContext', () => ({ useTenant: () => ({ currentTenant: { id: 'tenant-storage', name: 'Tenant', operatingModel: tenantState.operatingModel }, loading: false, isFullClusterView: false }) }))
vi.mock('@/contexts/RBACContext', () => ({ useRBAC: () => ({ hasPermission: () => true, hasPermissionOn: () => true, isAdmin: false, permissions: [] }) }))
vi.mock('./DeploymentProgress', () => ({ default: () => <div>Deployment started</div> }))
import DeployWizard from './DeployWizard'

const image = {
  slug: 'test-cloud', name: 'Test cloud image', vendor: 'debian', version: '13', arch: 'amd64',
  format: 'qcow2', downloadUrl: '', checksumUrl: null, defaultDiskSize: '20G', minMemory: 128,
  recommendedMemory: 2048, minCores: 1, recommendedCores: 2, ostype: 'l26', tags: [],
} as any
const vdcA = {
  id: 'vdc-a', name: 'DC A', connectionId: 'conn-a', enabled: true,
  storages: ['fast', 'archive'], quota: { maxStorageMb: null },
  storagePolicies: [
    { name: 'Gold', storageId: 'fast', quotaMb: 102400 },
    { name: 'Archive', storageId: 'archive', quotaMb: null },
  ],
  usage: { usedVcpus: 0, usedRamMb: 0, usedVms: 0, usedStorageMb: 20480, usedStorageByStorage: { fast: 20480 } },
}
const diskStorages = [
  { storage: 'fast', type: 'rbd', content: 'images', active: 1, enabled: 1, shared: 1, policy: { name: 'Gold' } },
  { storage: 'archive', type: 'nfs', content: 'images,iso', active: 1, enabled: 1, shared: 1, policy: { name: 'Archive' } },
  { storage: 'iso-library', type: 'nfs', content: 'iso', active: 1, enabled: 1 },
  { storage: 'ct-only', type: 'zfspool', content: 'rootdir', active: 1, enabled: 1 },
  { storage: 'offline', type: 'rbd', content: 'images', active: 0, enabled: 1 },
  { storage: 'disabled', type: 'nfs', content: 'images', active: 1, enabled: false },
]
let posted: any = null
let nodesCalls = 0
let placedNode = 'pve1'
let placementCalls = 0
let deployRefusesPlacement = false
function seed(options: { vdcs?: any[]; disks?: (connection: string) => Response | Promise<Response> } = {}) {
  const vdcs = options.vdcs ?? [vdcA]
  server.use(
    http.get('*/api/v1/connections', () => HttpResponse.json({ data: vdcs.map(v => ({ id: v.connectionId, name: v.name })) })),
    http.get('*/api/v1/vdcs', () => HttpResponse.json({ data: vdcs })),
    http.get('*/api/v1/connections/:id/nodes', () => {
      nodesCalls++
      return HttpResponse.json({ data: [{ node: 'pve1', status: 'online', cpu: 0.1, maxcpu: 4, mem: 1, maxmem: 10 }] })
    }),
    http.get('*/api/v1/connections/:id/vdc-placement', () => (placementCalls++, placedNode)
      ? HttpResponse.json({ data: { node: placedNode } })
      : HttpResponse.json({ error: 'No host', code: 'VDC_PLACEMENT_UNAVAILABLE' }, { status: 503 })),
    http.get('*/api/v1/connections/:id/cluster/nextid', () => HttpResponse.json({ data: 101 })),
    http.get('*/api/v1/connections/:id/network-choices', () => HttpResponse.json({ data: [{ name: 'tenant-net', kind: 'vnet', displayName: 'Tenant network' }] })),
    http.get('*/api/v1/connections/:id/nodes/:node/storages', ({ request, params }) => {
      if (new URL(request.url).searchParams.get('content') === 'iso') return HttpResponse.json({ data: [{ storage: 'iso-library', type: 'nfs', content: 'iso', active: 1, enabled: 1 }] })
      return options.disks?.(String(params.id)) ?? HttpResponse.json({ data: diskStorages })
    }),
    http.post('*/api/v1/templates/deploy', async ({ request }) => {
      posted = await request.json()
      if (deployRefusesPlacement) {
        return HttpResponse.json({ error: 'No host of this virtual datacenter can take a new guest right now.', code: 'VDC_PLACEMENT_UNAVAILABLE' }, { status: 503 })
      }
      return HttpResponse.json({ data: { id: 'deployment-15', vmid: 101 } })
    }),
  )
}
async function target() {
  await userEvent.click(screen.getByRole('button', { name: 'Next' }))
  return screen.findByRole('combobox', { name: 'Storage' })
}
async function chooseStorage(name: RegExp) {
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Storage' })).not.toHaveAttribute('aria-disabled', 'true'))
  await userEvent.click(screen.getByRole('combobox', { name: 'Storage' }))
  await userEvent.click(await screen.findByRole('option', { name }))
}
beforeEach(() => { tenantState.operatingModel = undefined; posted = null; nodesCalls = 0; placedNode = 'pve1'; placementCalls = 0; deployRefusesPlacement = false; document.cookie = 'pc_vdc_context=; Max-Age=0; path=/' })
afterEach(cleanup)

describe('DeployWizard tenant target storage', () => {
  it('offers writable active image storages with policy names and remaining or unlimited quota', async () => {
    seed()
    renderWithProviders(<DeployWizard open image={image} onClose={() => {}} />)
    const select = await target()
    await waitFor(() => expect(select).not.toHaveAttribute('aria-disabled', 'true'))
    await userEvent.click(select)
    const options = within(await screen.findByRole('listbox'))
    // The tenant reads the policy name and its quota, never the provider storage id.
    expect(await options.findByRole('option', { name: /^Gold.*80.0 GB quota remaining/ })).toBeInTheDocument()
    expect(options.getByRole('option', { name: /^Archive.*No storage quota/ })).toBeInTheDocument()
    expect(options.queryByText('fast')).toBeNull()
    expect(options.queryByText('archive')).toBeNull()
    expect(options.queryByRole('option', { name: /iso-library|ct-only|offline|disabled/ })).toBeNull()
  })

  it('numbers the storages that carry no policy, without showing their id', async () => {
    const plain = (storage: string) => ({ storage, type: 'rbd', content: 'images', active: 1, enabled: 1, shared: 1 })
    seed({
      vdcs: [{ ...vdcA, storages: ['ceph-b', 'ceph-a', 'fast'], storagePolicies: [vdcA.storagePolicies[0]] }],
      disks: () => HttpResponse.json({ data: [plain('ceph-b'), plain('ceph-a'), diskStorages[0]] }),
    })
    renderWithProviders(<DeployWizard open image={image} onClose={() => {}} />)
    const select = await target()
    await waitFor(() => expect(select).not.toHaveAttribute('aria-disabled', 'true'))
    await userEvent.click(select)
    const options = within(await screen.findByRole('listbox'))

    expect(await options.findByRole('option', { name: /^Standard storage 2/ })).toBeInTheDocument()
    expect(options.getAllByRole('option', { name: /^Standard storage/ })).toHaveLength(2)
    expect(options.queryByText(/ceph-/)).toBeNull()
  })

  it('an MSP tenant, which owns its clusters, keeps reading the storage ids', async () => {
    tenantState.operatingModel = 'msp'
    seed({ vdcs: [] })
    server.use(http.get('*/api/v1/connections', () => HttpResponse.json({ data: [{ id: 'conn-a', name: 'DC A' }] })))
    renderWithProviders(<DeployWizard open image={image} onClose={() => {}} />)
    const select = await target()
    await waitFor(() => expect(select).not.toHaveAttribute('aria-disabled', 'true'))
    await userEvent.click(select)
    const options = within(await screen.findByRole('listbox'))

    expect(await options.findByText('fast')).toBeInTheDocument()
    expect(options.queryByText('Gold')).toBeNull()
  })

  it('keeps a valid explicit choice across refetch and sends it in the deployment request', async () => {
    seed()
    const view = renderWithProviders(<DeployWizard open image={image} onClose={() => {}} />)
    await target()
    await chooseStorage(/^Archive/)
    view.rerender(<DeployWizard open={false} image={image} onClose={() => {}} />)
    view.rerender(<DeployWizard open image={image} onClose={() => {}} />)
    const select = await target()
    await waitFor(() => expect(select).toHaveTextContent('Archive'))
    await userEvent.type(screen.getByLabelText('VM Name'), 'tenant-storage-test')
    for (let step = 0; step < 3; step++) {
      const next = screen.getByRole('button', { name: 'Next' })
      await waitFor(() => expect(next).toBeEnabled())
      await userEvent.click(next)
    }
    await userEvent.click(screen.getByRole('button', { name: 'Deploy Now' }))
    await waitFor(() => expect(posted?.storage).toBe('archive'))
    expect(posted.connectionId).toBe('conn-a')
  })

  it('the review names the vDC and the storage policy, never the host or the storage id', async () => {
    placedNode = 'hv-secret-7'
    seed()
    renderWithProviders(<DeployWizard open image={image} onClose={() => {}} />)
    await target()
    await chooseStorage(/^Archive/)
    await userEvent.type(screen.getByLabelText('VM Name'), 'tenant-review-test')
    for (let step = 0; step < 3; step++) {
      const next = screen.getByRole('button', { name: 'Next' })
      await waitFor(() => expect(next).toBeEnabled())
      await userEvent.click(next)
    }
    await screen.findByRole('button', { name: 'Deploy Now' })

    expect(screen.getByText(/DC A.*Archive/)).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('hv-secret-7')
    expect(screen.queryByText(/→ archive/)).toBeNull()
  })

  it('asks the server for another host when the deploy is refused for its host', async () => {
    deployRefusesPlacement = true
    seed()
    renderWithProviders(<DeployWizard open image={image} onClose={() => {}} />)
    await target()
    await chooseStorage(/^Archive/)
    await userEvent.type(screen.getByLabelText('VM Name'), 'replaced-vm')
    for (let step = 0; step < 3; step++) {
      const next = screen.getByRole('button', { name: 'Next' })
      await waitFor(() => expect(next).toBeEnabled())
      await userEvent.click(next)
    }
    const before = placementCalls
    await userEvent.click(screen.getByRole('button', { name: 'Deploy Now' }))

    expect(await screen.findByText(/No host of this virtual datacenter/)).toBeInTheDocument()
    await waitFor(() => expect(placementCalls).toBe(before + 1))
  })

  it('says so when no host of the vDC can take the VM', async () => {
    placedNode = ''
    seed()
    renderWithProviders(<DeployWizard open image={image} onClose={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))

    expect(await screen.findByText(/No node of this vDC is available/)).toBeInTheDocument()
  })

  it('deploys on the node the server picks, without loading the node list', async () => {
    placedNode = 'pve-placed'
    seed()
    renderWithProviders(<DeployWizard open image={image} onClose={() => {}} />)
    await target()
    await chooseStorage(/^Archive/)
    await userEvent.type(screen.getByLabelText('VM Name'), 'placed-vm')
    for (let step = 0; step < 3; step++) {
      const next = screen.getByRole('button', { name: 'Next' })
      await waitFor(() => expect(next).toBeEnabled())
      await userEvent.click(next)
    }
    await userEvent.click(screen.getByRole('button', { name: 'Deploy Now' }))
    await waitFor(() => expect(posted?.node).toBe('pve-placed'))
    expect(nodesCalls).toBe(0)
  })

  it('rejects a late storage response from the previously selected vDC and uses the new vDC quota', async () => {
    let release!: () => void
    const delayed = new Promise<void>(resolve => { release = resolve })
    const requests: string[] = []
    const vdcB = { ...vdcA, id: 'vdc-b', name: 'DC B', connectionId: 'conn-b', storagePolicies: [{ name: 'Silver', storageId: 'fast', quotaMb: 51200 }], usage: { ...vdcA.usage, usedStorageByStorage: { fast: 40960 } } }
    seed({ vdcs: [vdcA, vdcB], disks: async connection => {
      requests.push(connection)
      if (connection === 'conn-a') { await delayed; return HttpResponse.json({ data: [{ ...diskStorages[0], storage: 'stale-storage' }] }) }
      return HttpResponse.json({ data: [{ ...diskStorages[0], policy: { name: 'Silver' } }] })
    } })
    renderWithProviders(<DeployWizard open image={image} onClose={() => {}} />)
    await target()
    await waitFor(() => expect(requests).toContain('conn-a'))
    await userEvent.click(screen.getByRole('combobox', { name: 'Select vDC' }))
    await userEvent.click(await screen.findByRole('option', { name: 'DC B' }))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Storage' })).toHaveTextContent('Silver'))
    await act(async () => release())
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Storage' })).toHaveTextContent('10.0 GB quota remaining'))
    expect(screen.queryByText('stale-storage')).toBeNull()
  })

  it('clears an unavailable selection on failed refetch and blocks advancing', async () => {
    let fail = false
    seed({ disks: () => fail ? new HttpResponse(null, { status: 503 }) : HttpResponse.json({ data: diskStorages }) })
    const view = renderWithProviders(<DeployWizard open image={image} onClose={() => {}} />)
    await target()
    await chooseStorage(/^Archive/)
    fail = true
    view.rerender(<DeployWizard open={false} image={image} onClose={() => {}} />)
    view.rerender(<DeployWizard open image={image} onClose={() => {}} />)
    await target()
    await userEvent.type(screen.getByLabelText('VM Name'), 'tenant-storage-test')
    // A 503 is reported as such, not as an empty vDC.
    await screen.findByText('The storage list could not be loaded. Retry, or contact your provider.')
    expect(screen.queryByText('No writable VM disk storage is available in this vDC.')).toBeNull()
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    expect(screen.getByRole('combobox', { name: 'Storage' })).not.toHaveTextContent('Archive')
  })

  it('offers only the storages the selected vDC grants when several vDCs share the connection', async () => {
    const vdcC = { ...vdcA, id: 'vdc-c', name: 'DC C', storages: ['other'], storagePolicies: [{ name: 'Bronze', storageId: 'other', quotaMb: null }] }
    seed({ vdcs: [vdcA, vdcC], disks: () => HttpResponse.json({ data: [
      ...diskStorages, { storage: 'other', type: 'rbd', content: 'images', active: 1, enabled: 1, shared: 1, policy: { name: 'Bronze' } },
    ] }) })
    renderWithProviders(<DeployWizard open image={image} onClose={() => {}} />)
    const select = await target()
    await waitFor(() => expect(select).not.toHaveAttribute('aria-disabled', 'true'))
    await userEvent.click(select)
    const options = within(await screen.findByRole('listbox'))
    expect(await options.findByRole('option', { name: /^Gold/ })).toBeInTheDocument()
    expect(options.getByRole('option', { name: /^Archive/ })).toBeInTheDocument()
    expect(options.queryByRole('option', { name: /other|Bronze/ })).toBeNull()
  })

  it('does not block the wizard when the quota lookup fails: the deploy route enforces it', async () => {
    let calls = 0
    seed()
    server.use(http.get('*/api/v1/vdcs', () => (++calls === 1 ? HttpResponse.json({ data: [vdcA] }) : new HttpResponse(null, { status: 503 }))))
    renderWithProviders(<DeployWizard open image={image} onClose={() => {}} />)
    const select = await target()
    await waitFor(() => expect(select).not.toHaveAttribute('aria-disabled', 'true'))
    await waitFor(() => expect(select).toHaveTextContent('Quota information unavailable'))
    await userEvent.type(screen.getByLabelText('VM Name'), 'tenant-storage-test')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled())
  })

  it('keeps the selected storage policy quota blocking on the hardware step', async () => {
    seed({ vdcs: [{ ...vdcA, storagePolicies: [{ name: 'Gold', storageId: 'fast', quotaMb: 25600 }] }] })
    renderWithProviders(<DeployWizard open image={image} onClose={() => {}} />)
    const select = await target()
    await waitFor(() => expect(select).toHaveTextContent('5.0 GB quota remaining'))
    await userEvent.type(screen.getByLabelText('VM Name'), 'tenant-storage-test')
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Disk Size')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled())
  })
})

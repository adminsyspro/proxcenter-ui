import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { renderWithProviders, screen, userEvent, waitFor } from '@/__tests__/setup/renderWithProviders'
import { server, http, HttpResponse } from '@/__tests__/setup/msw-server'

vi.mock('@/contexts/TenantContext', () => ({ useTenant: () => ({ currentTenant: { id: 'tenant-ci', name: 'Tenant' }, loading: false, isFullClusterView: false }) }))
vi.mock('@/contexts/RBACContext', () => ({ useRBAC: () => ({ hasPermission: () => true, hasPermissionOn: () => true, isAdmin: false, permissions: [] }) }))
vi.mock('./DeploymentProgress', () => ({ default: () => <div>Deployment started</div> }))
import DeployWizard from './DeployWizard'

const image = {
  slug: 'test-cloud', name: 'Test cloud image', vendor: 'debian', version: '13', arch: 'amd64',
  format: 'qcow2', downloadUrl: '', checksumUrl: null, defaultDiskSize: '20G', minMemory: 128,
  recommendedMemory: 2048, minCores: 1, recommendedCores: 2, ostype: 'l26', tags: [],
} as any
const vdc = {
  id: 'vdc-a', name: 'DC A', connectionId: 'conn-a', enabled: true,
  storages: ['fast', 'local'], quota: { maxStorageMb: null }, storagePolicies: [],
  usage: { usedVcpus: 0, usedRamMb: 0, usedVms: 0, usedStorageMb: 0, usedStorageByStorage: {} },
}

let posted: any = null
let contentReads: string[] = []
function seed(snippets: () => Response = () => HttpResponse.json({ data: [
  { storage: 'local', type: 'dir', content: 'snippets', active: 1, enabled: 1 },
  { storage: 'offline', type: 'dir', content: 'snippets', active: 0, enabled: 1 },
] })) {
  server.use(
    http.get('*/api/v1/connections', () => HttpResponse.json({ data: [{ id: 'conn-a', name: 'PVE-A' }] })),
    http.get('*/api/v1/vdcs', () => HttpResponse.json({ data: [vdc] })),
    http.get('*/api/v1/connections/:id/nodes', () => HttpResponse.json({ data: [{ node: 'pve1', status: 'online', cpu: 0.1, maxcpu: 4, mem: 1, maxmem: 10 }] })),
    // A vDC tenant does not pick its host: the wizard asks for the placement.
    http.get('*/api/v1/connections/:id/vdc-placement', () => HttpResponse.json({ data: { node: 'pve1' } })),
    http.get('*/api/v1/connections/:id/cluster/nextid', () => HttpResponse.json({ data: 101 })),
    http.get('*/api/v1/connections/:id/network-choices', () => HttpResponse.json({ data: [{ name: 'tenant-net', kind: 'vnet', displayName: 'Tenant network' }] })),
    http.get('*/api/v1/connections/:id/nodes/:node/storages', ({ request }) => {
      const content = new URL(request.url).searchParams.get('content')
      if (content === 'snippets') return snippets()
      if (content === 'iso') return HttpResponse.json({ data: [] })
      return HttpResponse.json({ data: [{ storage: 'fast', type: 'rbd', content: 'images', active: 1, enabled: 1, shared: 1 }] })
    }),
    http.get('*/api/v1/connections/:id/nodes/:node/storage/:storage/content', ({ params }) => {
      contentReads.push(String(params.storage))
      return HttpResponse.json({ data: [{ volid: 'local:snippets/edr.yaml' }, { volid: 'local:snippets/base.yaml' }] })
    }),
    http.post('*/api/v1/templates/deploy', async ({ request }) => {
      posted = await request.json()
      return HttpResponse.json({ data: { id: 'deployment-289', vmid: 101 } })
    }),
  )
}

const next = () => screen.getByRole('button', { name: 'Next' })
const fileInput = () => screen.getByRole('combobox', { name: 'Custom cloud-init file' })
async function toCloudInit() {
  await userEvent.click(next())
  await screen.findByRole('combobox', { name: 'Storage' })
  await userEvent.type(screen.getByLabelText('VM Name'), 'ci-file-test')
  for (let step = 0; step < 2; step++) {
    await waitFor(() => expect(next()).toBeEnabled())
    await userEvent.click(next())
  }
  return screen.findByRole('combobox', { name: 'Custom cloud-init file' })
}

beforeEach(() => { posted = null; contentReads = []; document.cookie = 'pc_vdc_context=; Max-Age=0; path=/' })
afterEach(cleanup)

describe('DeployWizard custom cloud-init file (roadmap#289)', () => {
  it('lists the snippets of the node and sends the chosen file and slot', async () => {
    seed()
    renderWithProviders(<DeployWizard open image={image} onClose={() => {}} />)
    await toCloudInit()
    await userEvent.click(fileInput())
    const options = await screen.findAllByRole('option')
    expect(options.map(o => o.textContent)).toEqual(['local:snippets/base.yaml', 'local:snippets/edr.yaml'])
    expect(contentReads).toEqual(['local'])
    await userEvent.click(screen.getByRole('option', { name: 'local:snippets/edr.yaml' }))
    await userEvent.click(screen.getByRole('combobox', { name: 'Use of the file' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Replaces the generated settings' }))
    await waitFor(() => expect(next()).toBeEnabled())
    await userEvent.click(next())
    await userEvent.click(screen.getByRole('button', { name: 'Deploy Now' }))
    await waitFor(() => expect(posted?.cloudInit?.customFile).toBe('local:snippets/edr.yaml'))
    expect(posted.cloudInit.customFileSlot).toBe('user')
  })

  it('blocks a file missing from a listed storage, not one on a storage it cannot list', async () => {
    seed()
    renderWithProviders(<DeployWizard open image={image} onClose={() => {}} />)
    await toCloudInit()
    await userEvent.type(fileInput(), 'local:snippets/gone.yaml')
    expect(await screen.findByText(/not on the target node/)).toBeInTheDocument()
    expect(next()).toBeDisabled()
    await userEvent.clear(fileInput())
    await userEvent.type(fileInput(), 'provider:snippets/edr.yaml')
    await waitFor(() => expect(next()).toBeEnabled())
    expect(screen.queryByText(/not on the target node/)).toBeNull()
  })

  it('blocks a malformed file and lets the server judge when the node cannot be read', async () => {
    seed(() => new HttpResponse(null, { status: 503 }))
    renderWithProviders(<DeployWizard open image={image} onClose={() => {}} />)
    await toCloudInit()
    await userEvent.type(fileInput(), 'local:snippets/a,b.yaml')
    expect(await screen.findByText(/Expected storage:snippets\/file/)).toBeInTheDocument()
    expect(next()).toBeDisabled()
    await userEvent.clear(fileInput())
    await userEvent.type(fileInput(), 'local:snippets/gone.yaml')
    await waitFor(() => expect(next()).toBeEnabled())
    expect(contentReads).toEqual([])
  })
})

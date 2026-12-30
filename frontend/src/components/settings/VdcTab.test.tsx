/**
 * Component tests for VdcTab.tsx — the multi-vDC create flow.
 *
 * Covers the P1 behaviours: the cluster picker only offers provider-pool
 * clusters the tenant doesn't cover yet, the "tenant already has vDCs"
 * banner, the derived "tenant — cluster" name/slug, and the optional
 * custom Name field (empty = derived fallback at submit time).
 *
 * Not covered here: the edit dialog (DataGrid row actions) and the PBS
 * draft binding — both ride on the same fetch plumbing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'

import { renderWithProviders, screen, fireEvent, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import VdcTab from '@/components/settings/VdcTab'
import LicenseContext from '@/contexts/LicenseContext'

const TENANTS = [
  { id: 'default', name: 'Provider', slug: 'default' },
  { id: 't1', name: 'ACME', slug: 'acme' },
]

const CONNECTIONS = [
  { id: 'c1', name: 'paris', type: 'pve', inProviderPool: true },
  { id: 'c2', name: 'frankfurt', type: 'pve', inProviderPool: true },
  { id: 'c3', name: 'msp-own', type: 'pve', inProviderPool: false },
]

const EXISTING_VDC = {
  id: 'vdc-1',
  name: 'ACME — paris',
  slug: 'acme-paris',
  tenantId: 't1',
  connectionId: 'c1',
  nodes: ['pve1'],
  primaryStorage: 'shared-nfs',
  enabled: true,
  quota: {},
  usage: { usedVms: 0 },
  storagePolicies: [
    { policyId: 'sp1', name: 'gold', storageId: 'ceph-fast', iopsRd: null, iopsWr: null, mbpsRd: null, mbpsWr: null, quotaMb: 51200 },
  ],
}

const CONN_POLICIES = [
  { id: 'sp1', name: 'gold', storageId: 'ceph-fast', vdcCount: 1 },
  { id: 'sp2', name: 'bronze', storageId: 'nfs-slow', vdcCount: 0 },
]

let posted: any
let putBody: any

function jsonRes(body: any, status = 200) {
  return { ok: status < 400, status, json: async () => body } as Response
}

beforeEach(() => {
  posted = undefined
  putBody = undefined
  vi.stubGlobal('fetch', vi.fn(async (input: any, init?: any) => {
    const url = String(input)

    if (url.endsWith('/api/v1/admin/vdcs') && init?.method === 'POST') {
      posted = JSON.parse(init.body)
      return jsonRes({ data: { id: 'vdc-new', name: posted.name } }, 201)
    }
    if (url.endsWith(`/api/v1/admin/vdcs/${EXISTING_VDC.id}`) && init?.method === 'PUT') {
      putBody = JSON.parse(init.body)
      return jsonRes({ data: { ...EXISTING_VDC, ...putBody } })
    }
    if (url.endsWith('/api/v1/admin/vdcs')) return jsonRes({ data: [EXISTING_VDC] })
    if (url.includes('/users')) return jsonRes({ data: [] })
    if (url.endsWith('/api/v1/tenants')) return jsonRes({ data: TENANTS })
    if (url.includes('type=pve')) return jsonRes({ data: CONNECTIONS })
    if (url.includes('type=pbs')) return jsonRes({ data: [] })
    if (url.includes('available-resources')) {
      return jsonRes({ data: { nodes: [{ name: 'pve1', status: 'online' }], storages: [{ id: 'shared-nfs', type: 'nfs', maxdisk: 1000 }] } })
    }
    if (url.includes('provider-bridges?scope=vlan-pool')) {
      return jsonRes({ data: [{ iface: 'vmbr0', nodes: ['pve1'], type: 'bridge', vlanAware: true }] })
    }
    if (url.includes('provider-bridges')) return jsonRes({ data: [] })
    if (url.includes('/connections/c1/storage-policies')) return jsonRes({ data: CONN_POLICIES })
    if (url.includes('storage-policies')) return jsonRes({ data: [] })
    return jsonRes({ data: [] })
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

/** Open the create dialog, pick tenant ACME, return the dialog scope. */
async function openCreateDialog() {
  renderWithProviders(<VdcTab />)

  // The Create button stays disabled until the tenants dropdown has loaded.
  const createBtn = await screen.findByRole('button', { name: 'Create vDC' })
  await waitFor(() => expect(createBtn.hasAttribute('disabled')).toBe(false))
  fireEvent.click(createBtn)

  const dialog = await screen.findByRole('dialog')
  const scope = within(dialog)

  const tenantInput = scope.getByLabelText(/^Tenant/)
  fireEvent.change(tenantInput, { target: { value: 'ACME' } })
  fireEvent.click(await screen.findByRole('option', { name: 'ACME' }))

  return scope
}

async function pickCluster(scope: ReturnType<typeof within>, name: string) {
  const clusterInput = scope.getByLabelText(/^Cluster/)
  fireEvent.change(clusterInput, { target: { value: name } })
  fireEvent.click(await screen.findByRole('option', { name }))
}

async function submitCreate(scope: ReturnType<typeof within>) {
  const submit = scope.getByRole('button', { name: 'Create' })
  // Enabled once /available-resources auto-filled nodes + primary storage.
  await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false))
  fireEvent.click(submit)
  await waitFor(() => expect(posted).toBeDefined())
}

describe('VdcTab — create dialog (multi-vDC)', () => {
  it('only offers free provider-pool clusters when the tenant already has a vDC', async () => {
    const scope = await openCreateDialog()

    // The occupied-cluster info banner was dropped (the picker already hides
    // those clusters); only the "every cluster is taken" warning remains, and
    // frankfurt is still free here so no alert at all.
    expect(scope.queryByText(/already has a vDC/i)).toBeNull()

    // Cluster picker: paris is occupied, msp-own is not in the provider pool.
    const clusterInput = scope.getByLabelText(/^Cluster/)
    fireEvent.mouseDown(clusterInput)
    fireEvent.change(clusterInput, { target: { value: '' } })
    const options = await screen.findAllByRole('option')
    const labels = options.map((o) => o.textContent)
    expect(labels).toContain('frankfurt')
    expect(labels).not.toContain('paris')
    expect(labels).not.toContain('msp-own')
  })

  it('derives the "tenant — cluster" name and slug when the Name field is left empty', async () => {
    const scope = await openCreateDialog()
    await pickCluster(scope, 'frankfurt')

    // The Name placeholder previews the derived name.
    const nameInput = scope.getByLabelText(/^Name/) as HTMLInputElement
    expect(nameInput.placeholder).toBe('ACME — frankfurt')

    await submitCreate(scope)

    expect(posted).toMatchObject({
      tenantId: 't1',
      connectionId: 'c2',
      name: 'ACME — frankfurt',
      slug: 'acme-frankfurt',
      primaryStorage: 'shared-nfs',
      nodes: ['pve1'],
    })
  })

  it('keeps a custom Name typed by the operator', async () => {
    const scope = await openCreateDialog()
    await pickCluster(scope, 'frankfurt')

    fireEvent.change(scope.getByLabelText(/^Name/), { target: { value: 'Prod Frankfurt' } })

    await submitCreate(scope)

    expect(posted.name).toBe('Prod Frankfurt')
    expect(posted.slug).toBe('acme-frankfurt')
  })

  it('adds a VLAN pool range and sends it in the create payload', async () => {
    const scope = await openCreateDialog()
    await pickCluster(scope, 'frankfurt')

    // VLAN pools live in the Network tab; the block only renders once the
    // resources fetch resolves, same gate as the Shared Bridges block above it.
    fireEvent.click(scope.getByRole('tab', { name: /network/i }))
    await scope.findByText('VLAN pools')

    const addBtn = scope.getByRole('button', { name: 'Add a range' })
    await waitFor(() => expect(addBtn.hasAttribute('disabled')).toBe(false))
    fireEvent.click(addBtn)

    fireEvent.mouseDown(scope.getByLabelText('Bridge'))
    fireEvent.click(await screen.findByRole('option', { name: 'vmbr0' }))

    fireEvent.change(scope.getByLabelText('First VLAN ID'), { target: { value: '100' } })
    fireEvent.change(scope.getByLabelText('Last VLAN ID'), { target: { value: '199' } })

    await submitCreate(scope)

    expect(posted.vlanPools).toEqual([{ bridge: 'vmbr0', rangeStart: 100, rangeEnd: 199 }])
  })

  it('keeps the field of the other range when one is removed above it', async () => {
    const scope = await openCreateDialog()
    await pickCluster(scope, 'frankfurt')
    fireEvent.click(scope.getByRole('tab', { name: /network/i }))
    await scope.findByText('VLAN pools')

    const addBtn = scope.getByRole('button', { name: 'Add a range' })
    await waitFor(() => expect(addBtn.hasAttribute('disabled')).toBe(false))
    fireEvent.click(addBtn)
    fireEvent.click(addBtn)

    const [first, second] = scope.getAllByLabelText('First VLAN ID')
    fireEvent.change(first, { target: { value: '100' } })
    fireEvent.change(second, { target: { value: '300' } })
    const row = first.closest('.MuiStack-root') as HTMLElement
    fireEvent.click(within(row).getByRole('button'))

    expect(scope.getByLabelText('First VLAN ID')).toBe(second)
    expect(second).toHaveValue(300)
  })
})

describe('VdcTab: edit dialog storage policy assignments', () => {
  async function openEditDialog() {
    renderWithProviders(<VdcTab />)
    const nameCell = await screen.findByText(/^ACME/)

    // Scope to the DataGrid row: StoragePoliciesSection (rendered above the
    // vDC list) has its own pencil icons for editing policies, so a
    // page-wide icon-class query would grab the wrong dialog.
    const row = nameCell.closest('[role="row"]') as HTMLElement
    const editBtn = row.querySelector('.ri-pencil-line')?.closest('button') as HTMLElement
    fireEvent.click(editBtn)

    const dialog = await screen.findByRole('dialog')
    return within(dialog)
  }

  it('hydrates an existing assignment with its quota converted from MB to GB', async () => {
    const scope = await openEditDialog()

    await scope.findByText('Storage policies')
    // 51200 MB -> 50 GB
    await waitFor(() => expect(scope.getByDisplayValue('50')).toBeInTheDocument())
    expect(scope.getByText('gold')).toBeInTheDocument()
  })

  it('sends storagePolicies with quotaMb converted in the PUT payload, dropping a row left without a policy', async () => {
    const scope = await openEditDialog()
    fireEvent.click(scope.getByRole('tab', { name: /storage/i }))
    await scope.findByText('Storage policies')
    await waitFor(() => expect(scope.getByDisplayValue('50')).toBeInTheDocument())

    // Add a second row and leave it without picking a policy: it must be
    // dropped from the payload instead of sent with an empty policyId.
    const addBtn = scope.getByRole('button', { name: 'Attach a policy' })
    await waitFor(() => expect(addBtn.hasAttribute('disabled')).toBe(false))
    fireEvent.click(addBtn)

    const saveBtn = scope.getByRole('button', { name: 'Update' })
    await waitFor(() => expect(saveBtn.hasAttribute('disabled')).toBe(false))
    fireEvent.click(saveBtn)

    await waitFor(() => expect(putBody).toBeDefined())
    expect(putBody.storagePolicies).toEqual([{ policyId: 'sp1', quotaMb: 51200 }])
  })
})

/** Serve extra routes on top of the default fetch stub of this file. */
function withRoutes(extra: (url: string, init?: any) => Response | undefined) {
  const base = globalThis.fetch as unknown as (input: any, init?: any) => Promise<Response>
  const mock = vi.fn(async (input: any, init?: any) => extra(String(input), init) ?? base(input, init))

  vi.stubGlobal('fetch', mock)

  return mock
}

describe('VdcTab: create-time PBS draft', () => {
  it('fetches the datastores of the picked PBS connection and offers them', async () => {
    const mock = withRoutes((url) => {
      if (url.includes('type=pbs')) return jsonRes({ data: [{ id: 'pbs 1', name: 'pbs-paris', fingerprint: 'AA:BB' }] })
      if (url === '/api/v1/admin/pbs-connections/pbs%201/datastores') return jsonRes({ data: ['ds-main', 'ds-cold'] })

      return undefined
    })

    const scope = await openCreateDialog()

    await pickCluster(scope, 'frankfurt')
    fireEvent.click(scope.getByRole('tab', { name: /storage/i }))
    const toggle = await scope.findByRole('switch', { name: 'Configure backup' })

    await waitFor(() => expect(toggle).not.toBeDisabled())
    fireEvent.click(toggle)

    fireEvent.mouseDown(scope.getByRole('combobox', { name: /PBS connection/ }))
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: 'pbs-paris' }))

    await waitFor(() => expect(mock).toHaveBeenCalledWith('/api/v1/admin/pbs-connections/pbs%201/datastores'))

    fireEvent.mouseDown(scope.getByRole('combobox', { name: /Datastore/ }))
    await waitFor(() => {
      const labels = within(screen.getByRole('listbox')).getAllByRole('option').map((o) => o.textContent)

      expect(labels).toEqual(['ds-main', 'ds-cold'])
    })
  })
})

describe('VdcTab: vDC list backups column', () => {
  it('retries a failed PVE storage creation, then reloads the vDC list', async () => {
    const retries: string[] = []
    let listCalls = 0
    const mock = withRoutes((url, init) => {
      if (url.endsWith('/retry-pve-storage') && init?.method === 'POST') {
        retries.push(url)

        return jsonRes({ ok: true })
      }
      if (url.endsWith('/api/v1/admin/vdcs') && !init?.method) {
        listCalls++

        return jsonRes({ data: [{ ...EXISTING_VDC, pbsBindings: [{ id: 'b 1', pbsConnectionName: 'pbs-paris', datastore: 'ds-main', namespace: 'tenant-acme', pveStorages: [] }] }] })
      }

      return undefined
    })

    renderWithProviders(<VdcTab />)
    const retry = await screen.findByRole('button', { name: 'Retry PVE storage creation' })
    const before = listCalls

    fireEvent.click(retry)

    await screen.findByText('PVE storage created successfully.')
    expect(retries).toEqual(['/api/v1/admin/vdcs/vdc-1/pbs-bindings/b%201/retry-pve-storage'])
    await waitFor(() => expect(listCalls).toBe(before + 1))
    expect(mock).toHaveBeenCalled()
  })
})

describe('VdcTab: blank VM switch (#1171)', () => {
  it('stays off for an existing vDC and sends it once turned on', async () => {
    renderWithProviders(<VdcTab />)
    const row = (await screen.findByText(/^ACME/)).closest('[role="row"]') as HTMLElement
    fireEvent.click(row.querySelector('.ri-pencil-line')?.closest('button') as HTMLElement)
    const scope = within(await screen.findByRole('dialog'))

    fireEvent.click(scope.getByRole('tab', { name: /compute/i }))
    const toggle = await scope.findByLabelText('Allow blank VMs')
    expect((toggle as HTMLInputElement).checked).toBe(false)
    fireEvent.click(toggle)

    const saveBtn = scope.getByRole('button', { name: 'Update' })
    await waitFor(() => expect(saveBtn.hasAttribute('disabled')).toBe(false))
    fireEvent.click(saveBtn)

    await waitFor(() => expect(putBody).toBeDefined())
    expect(putBody.allowBlankVms).toBe(true)
  })

  it('creates a vDC closed to blank VMs unless the switch is turned on', async () => {
    const scope = await openCreateDialog()
    await pickCluster(scope, 'frankfurt')
    await submitCreate(scope)

    expect(posted.allowBlankVms).toBe(false)
  })
})

describe('VdcTab: GPU contingent saved by the dialog (#672)', () => {
  const ENTRY = {
    id: 'e1', kind: 'vgpu', modelKey: '0x10de:0x2231', modelName: 'RTX A5000', profileName: 'RTXA5000-12Q',
    count: 1, held: 1, overCommitted: false,
  }
  const OFFER = { kind: 'vgpu', modelKey: '0x10de:0x2231', modelName: 'RTX A5000', profileName: 'RTXA5000-12Q', fbMemory: 12288, freeNow: 3 }

  let gpuPutStatus: number
  let gpuPuts: Array<{ url: string; body: any }>
  let writes: string[]

  beforeEach(() => {
    gpuPutStatus = 200
    gpuPuts = []
    writes = []
    withRoutes((url, init) => {
      if (init?.method) writes.push(`${init.method} ${url}`)
      if (url.endsWith('/gpu/quota') && init?.method === 'PUT') {
        const body = JSON.parse(init.body)
        gpuPuts.push({ url, body })
        return gpuPutStatus === 200
          ? jsonRes({ data: { entries: [], offers: [OFFER], readable: true } })
          : jsonRes({ error: 'unavailable' }, gpuPutStatus)
      }
      if (url.endsWith('/gpu/quota')) return jsonRes({ data: { entries: [ENTRY], offers: [OFFER], readable: true } })

      return undefined
    })
  })

  function renderLicensed() {
    renderWithProviders(
      <LicenseContext.Provider value={{ hasFeature: () => true } as any}>
        <VdcTab />
      </LicenseContext.Provider>,
    )
  }

  async function openEditQuotas() {
    renderLicensed()
    const row = (await screen.findByText(/^ACME/)).closest('[role="row"]') as HTMLElement
    fireEvent.click(row.querySelector('.ri-pencil-line')?.closest('button') as HTMLElement)
    const scope = within(await screen.findByRole('dialog'))
    fireEvent.click(scope.getByRole('tab', { name: /quotas/i }))
    await scope.findByText('RTXA5000-12Q')

    return scope
  }

  async function clickUpdate(scope: ReturnType<typeof within>) {
    const saveBtn = scope.getByRole('button', { name: 'Update' })
    await waitFor(() => expect(saveBtn.hasAttribute('disabled')).toBe(false))
    fireEvent.click(saveBtn)
    await waitFor(() => expect(putBody).toBeDefined())
  }

  it('does not write the contingent when it did not change', async () => {
    const scope = await openEditQuotas()
    await clickUpdate(scope)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(gpuPuts).toHaveLength(0)
  })

  it('writes an empty contingent after the vDC once the switch is turned off', async () => {
    const scope = await openEditQuotas()
    fireEvent.click(scope.getByRole('switch', { name: 'GPU / vGPU' }))
    expect(scope.getByTestId('gpu-quota-notice').textContent).toMatch(/already attached stay in place/i)
    await clickUpdate(scope)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(gpuPuts).toEqual([{ url: '/api/v1/vdcs/vdc-1/gpu/quota', body: { entries: [] } }])
    expect(writes.indexOf('PUT /api/v1/admin/vdcs/vdc-1')).toBeLessThan(writes.indexOf('PUT /api/v1/vdcs/vdc-1/gpu/quota'))
  })

  it('writes the edited count with the full list', async () => {
    const scope = await openEditQuotas()
    fireEvent.change(scope.getByRole('spinbutton', { name: 'RTX A5000 · RTXA5000-12Q' }), { target: { value: '3' } })
    await clickUpdate(scope)
    await waitFor(() => expect(gpuPuts).toHaveLength(1))
    expect(gpuPuts[0].body.entries).toEqual([
      { kind: 'vgpu', modelKey: '0x10de:0x2231', modelName: 'RTX A5000', profileName: 'RTXA5000-12Q', count: 3 },
    ])
  })

  it('holds the save while a count is out of range', async () => {
    const scope = await openEditQuotas()
    fireEvent.change(scope.getByRole('spinbutton', { name: 'RTX A5000 · RTXA5000-12Q' }), { target: { value: '0' } })
    await waitFor(() => expect(scope.getByRole('button', { name: 'Update' }).hasAttribute('disabled')).toBe(true))
  })

  it('keeps the dialog open on the Quotas tab with the error when the contingent write fails', async () => {
    gpuPutStatus = 500
    const scope = await openEditQuotas()
    fireEvent.click(scope.getByRole('switch', { name: 'GPU / vGPU' }))
    fireEvent.click(scope.getByRole('tab', { name: /general/i }))
    await clickUpdate(scope)
    await waitFor(() => expect(gpuPuts).toHaveLength(1))
    expect(await scope.findByText(/Could not save the GPU contingent/i)).toBeTruthy()
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(scope.getByRole('tab', { name: /quotas/i }).getAttribute('aria-selected')).toBe('true')
    expect(scope.getByRole('button', { name: 'Update' }).hasAttribute('disabled')).toBe(false)
  })

  it('creates the vDC with the GPU row switched on and writes nothing before profiles can be picked', async () => {
    renderLicensed()
    const createBtn = await screen.findByRole('button', { name: 'Create vDC' })
    await waitFor(() => expect(createBtn.hasAttribute('disabled')).toBe(false))
    fireEvent.click(createBtn)
    const scope = within(await screen.findByRole('dialog'))
    fireEvent.change(scope.getByLabelText(/^Tenant/), { target: { value: 'ACME' } })
    fireEvent.click(await screen.findByRole('option', { name: 'ACME' }))
    await pickCluster(scope, 'frankfurt')

    fireEvent.click(scope.getByRole('tab', { name: /quotas/i }))
    fireEvent.click(scope.getByRole('switch', { name: 'GPU / vGPU' }))
    expect(scope.getByTestId('gpu-quota-notice').textContent).toMatch(/once the vDC is saved/i)

    await submitCreate(scope)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(gpuPuts).toHaveLength(0)
    expect(writes.some((w) => w.includes('/gpu/quota'))).toBe(false)
  })
})

describe('VdcTab: a vDC that still has VDI pools', () => {
  it('says which pools hold it, and deletes it with them once they are given up', async () => {
    const pools = [{ id: 'p2', name: 'Accounting', desktops: 2, domain: false }, { id: 'p1', name: 'Sales', desktops: 1, domain: true }]
    const deletions: string[] = []
    const answer = fetch as unknown as (input: any, init?: any) => Promise<Response>
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: any) => {
      if (init?.method !== 'DELETE') return answer(input, init)
      deletions.push(String(input))
      return deletions.length === 1 ? jsonRes({ error: 'raw', code: 'VDC_HAS_VDI_POOLS', pools: ['Accounting', 'Sales'], vdiPools: pools }, 409) : jsonRes({ data: { success: true } })
    }))
    renderWithProviders(<VdcTab />)
    const row = (await screen.findByText(/^ACME/)).closest('[role="row"]') as HTMLElement
    fireEvent.click(row.querySelector('.ri-delete-bin-line')?.closest('button') as HTMLElement)
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
    const dialog = within(await screen.findByRole('dialog'))
    expect(await dialog.findByText(/VDI pools: Accounting, Sales\./)).toBeInTheDocument()
    expect(dialog.getByText('2 VDI pools, 3 machines')).toBeInTheDocument()
    expect(dialog.getByText(/stay enabled in Active Directory/)).toBeInTheDocument()
    expect(dialog.getByRole('button', { name: 'Delete' })).toBeDisabled()
    fireEvent.click(dialog.getByRole('checkbox', { name: /Delete anyway/ }))
    fireEvent.click(dialog.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(deletions.map(u => new URL(u, 'http://x').searchParams.get('abandonVdiPools'))).toEqual([null, 'p2,p1'])
  })
})

describe('VdcTab showback sub-tab (roadmap#286)', () => {
  it('is hidden without the showback licence feature', async () => {
    renderWithProviders(<VdcTab />)
    await screen.findByRole('tab', { name: /Usage history/ })

    expect(screen.queryByRole('tab', { name: /Showback/ })).toBeNull()
  })

  it('opens the showback section with it', async () => {
    renderWithProviders(
      <LicenseContext.Provider value={{ hasFeature: (id: string) => id === 'showback' } as any}>
        <VdcTab />
      </LicenseContext.Provider>,
    )
    fireEvent.click(await screen.findByRole('tab', { name: /Showback/ }))

    expect(await screen.findByText('Price grid')).toBeInTheDocument()
  })
})

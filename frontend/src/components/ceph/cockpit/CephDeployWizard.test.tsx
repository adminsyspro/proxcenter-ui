import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'

/*
   ui#1450: the Ceph deploy wizard. Check the nodes, install the packages where
   they are missing (pveceph over SSH), initialize (PVE API), add monitors,
   create the OSDs on the free disks, then the first pool: a cluster guests
   can use. It also finishes the setup of a cluster left without OSD or pool.
*/

const toast = { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }
vi.mock('@/contexts/ToastContext', () => ({ useToast: () => toast }))
const waitMock = vi.fn()
vi.mock('@/lib/proxmox/waitForTaskClient', () => ({ waitForPveTask: (...a: unknown[]) => waitMock(...a) }))

import CephDeployWizard from './CephDeployWizard'

const fetchMock = vi.fn()
const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data })
const node = (name: string, ceph: string, over: Record<string, unknown> = {}) => ({
  node: name, online: true, address: `10.42.0.${name.slice(-1)}`, ceph, pveVersion: '9.2.26', repository: 'no-subscription', ssh: 'ok',
  networks: [
    // Sorted by the server (nodeNetworks), as Proxmox lists them.
    { network: '10.10.10.0/24', iface: 'vmbr1', type: 'bridge', address: `10.10.10.${name.slice(-1)}` },
    { network: '10.42.0.0/24', iface: 'vmbr0', type: 'bridge', address: `10.42.0.${name.slice(-1)}` },
  ],
  ...over,
})
const CANDIDATES = [{ id: 'c2', name: 'LAB' }]

let preflight: unknown
let installLog: { status: string; logs: string }
const disk = (devpath: string, sizeGiB = 32) => ({ devpath, sizeBytes: sizeGiB * 1073741824, model: 'QEMU_HARDDISK', serial: devpath, type: 'hdd', wearout: 'N/A' })
let disks: Record<string, { disks: unknown[]; journalDisks: unknown[]; ssh: string }>
let osdCreate: (node: string, body: Record<string, unknown>) => ReturnType<typeof json>

function routes() {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/connections/c2/ceph/preflight') return json({ data: preflight })
    if (url.endsWith('/ceph/install') && init?.method === 'POST') return json({ data: { started: true } })
    if (url.endsWith('/ceph/install')) return json({ data: installLog })
    if (url === '/api/v1/connections/c2/ceph/init') return json({ data: { upid: 'UPID:pve1:1:2:3:cephcreatemon:mon.pve1:x:', node: 'pve1', hasCeph: true } })
    if (url.endsWith('/ceph/create')) return json({ data: { upid: 'UPID:pve2:1:2:3:cephcreatemon:mon.pve2:x:', node: 'pve2' } })
    const nodeOf = /\/nodes\/([^/]+)\//.exec(url)?.[1] ?? ''
    if (url.endsWith('/ceph/disks')) return json({ data: disks[nodeOf] ?? { disks: [], journalDisks: [], ssh: 'ok' } })
    if (url.endsWith('/ceph/osd') && init?.method === 'POST') return osdCreate(nodeOf, JSON.parse(String(init.body)))
    if (url === '/api/v1/connections/c2/ceph/pools' && init?.method === 'POST') return json({ data: { upid: 'UPID:pve1:1:2:3:cephcreatepool:vm-pool:x:', node: 'pve1' } })
    throw new Error(`unexpected ${url}`)
  })
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  waitMock.mockReset()
  waitMock.mockResolvedValue({ outcome: 'ok' })
  preflight = { nodes: [node('pve1', 'installed'), node('pve2', 'installed'), node('pve3', 'installed')], releases: ['tentacle', 'squid'] }
  installLog = { status: 'COMPLETED', logs: 'installed ceph tentacle successfully!' }
  disks = {
    pve1: { disks: [disk('/dev/sdb'), disk('/dev/sdc', 16)], journalDisks: [], ssh: 'ok' },
    pve2: { disks: [disk('/dev/sdb')], journalDisks: [], ssh: 'ok' },
    pve3: { disks: [disk('/dev/sdb')], journalDisks: [], ssh: 'ok' },
  }
  osdCreate = node => json({ data: { upid: `UPID:${node}:1:2:3:cephcreateosd:sdb:x:`, node } })
  routes()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const posts = () => fetchMock.mock.calls.filter(([, i]) => i?.method === 'POST').map(([u, i]) => [u, JSON.parse(String(i.body))])

function open(onInitialized = vi.fn()) {
  renderWithProviders(<CephDeployWizard open candidates={CANDIDATES} onClose={vi.fn()} onInitialized={onInitialized} onOpenCluster={vi.fn()} />)
  return within(screen.getByRole('dialog'))
}

/** Through the check, the initialization and the monitors, to the OSD step. */
async function toOsdStep() {
  const d = open()
  await d.findByText('pve3')
  fireEvent.click(d.getByRole('button', { name: 'Next' }))
  fireEvent.click(await d.findByRole('button', { name: 'Initialize' }))
  fireEvent.click(await d.findByRole('button', { name: 'Create monitors' }))
  // Each node's disks are read on their own: wait until every node has answered.
  for (const n of ['pve1', 'pve2', 'pve3']) await within(await d.findByTestId(`osd-node-${n}`)).findByText(/\/dev\/sdb/)
  return d
}

const osdPosts = () => posts().filter(([u]) => String(u).endsWith('/ceph/osd')).map(([u, b]) => [String(u).split('/nodes/')[1], b])

async function pickOption(combo: HTMLElement, name: string | RegExp) {
  fireEvent.mouseDown(combo)
  fireEvent.click(await screen.findByRole('option', { name }))
}

describe('CephDeployWizard', () => {
  it('lists the nodes, skips the install when every node has the packages, initializes and adds monitors', async () => {
    const onInitialized = vi.fn()
    const d = open(onInitialized)
    expect(await d.findByText('pve3')).toBeInTheDocument()
    expect(d.getByRole('heading', { name: 'Check the nodes' })).toBeInTheDocument()
    // Each node with the product's Proxmox node glyph and its state pip.
    expect(d.getAllByTestId('preflight-node').map(r => within(r).getByTestId('node-glyph'))).toHaveLength(3)
    fireEvent.click(d.getByRole('button', { name: 'Next' }))

    expect(await d.findByRole('combobox', { name: 'Public network' })).toHaveTextContent('10.42.0.0/24')
    // The networks come from Proxmox (the node's interfaces), with their bridge, as in Proxmox's own dialog.
    fireEvent.mouseDown(d.getByRole('combobox', { name: 'Cluster network' }))
    expect((await screen.findAllByRole('option')).map(o => o.textContent)).toEqual(['Same as public', '10.10.10.0/24vmbr1 · 10.10.10.1', '10.42.0.0/24vmbr0 · 10.42.0.1'])
    fireEvent.click(screen.getByRole('option', { name: /10\.10\.10\.0\/24/ }))
    fireEvent.mouseDown(d.getByRole('combobox', { name: 'First monitor' }))
    expect(within(await screen.findByRole('option', { name: /pve2/ })).getByTestId('node-glyph')).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' })
    expect(d.getByRole('heading', { name: 'Configure the cluster' })).toBeInTheDocument()
    fireEvent.click(d.getByRole('button', { name: 'Initialize' }))
    await waitFor(() => expect(onInitialized).toHaveBeenCalledWith('c2'))
    expect(posts()[0]).toEqual(['/api/v1/connections/c2/ceph/init', { node: 'pve1', network: '10.42.0.0/24', clusterNetwork: '10.10.10.0/24', size: 3, minSize: 2, allowSingleCopy: false }])

    expect(await d.findByRole('heading', { name: 'Add monitors' })).toBeInTheDocument()
    fireEvent.click(await d.findByRole('button', { name: 'Create monitors' }))
    expect(await d.findByTestId('osd-node-pve3')).toBeInTheDocument()
    expect(d.getByRole('heading', { name: 'Create the OSDs' })).toBeInTheDocument()
    expect(posts().slice(1).map(([u, b]) => [u, b.kind])).toEqual([
      ['/api/v1/connections/c2/nodes/pve2/ceph/create', 'mon'],
      ['/api/v1/connections/c2/nodes/pve2/ceph/create', 'mgr'],
      ['/api/v1/connections/c2/nodes/pve3/ceph/create', 'mon'],
      ['/api/v1/connections/c2/nodes/pve3/ceph/create', 'mgr'],
    ])
  })

  it('keeps the cluster name once the cluster has Ceph and leaves the candidates', async () => {
    const props = { open: true, onClose: vi.fn(), onInitialized: vi.fn(), onOpenCluster: vi.fn() }
    const view = renderWithProviders(<CephDeployWizard {...props} candidates={CANDIDATES} />)
    await screen.findByText('pve3')
    view.rerender(<CephDeployWizard {...props} candidates={[]} />)
    expect(screen.getByRole('dialog')).toHaveTextContent('Deploy Ceph on LAB')
  })

  it('installs the packages on the nodes without them', async () => {
    preflight = { nodes: [node('pve1', 'absent'), node('pve2', 'installed'), node('pve3', 'absent')], releases: ['tentacle', 'squid'] }
    const d = open()
    await d.findByText('pve3')
    fireEvent.click(d.getByRole('button', { name: 'Next' }))
    // The nodes to install sit in a table, like the check; the two choices have the same width.
    expect(await d.findByRole('heading', { name: 'Install the Ceph packages' })).toBeInTheDocument()
    expect(d.getByText('pveceph installs Ceph over SSH on the 2 nodes below, all at once. Each node must reach the chosen repository.')).toBeInTheDocument()
    expect(d.getByRole('columnheader', { name: 'Installation' })).toBeInTheDocument()
    expect(d.getAllByTestId('install-node').map(r => r.textContent)).toEqual(['pve1Waiting', 'pve3Waiting'])
    // The release with its version number, as Proxmox VE names it.
    expect(d.getByRole('combobox', { name: 'Ceph version' })).toHaveTextContent('Tentacle (20.2)')
    fireEvent.mouseDown(d.getByRole('combobox', { name: 'Ceph version' }))
    expect((await screen.findAllByRole('option')).map(o => o.textContent)).toEqual(['Tentacle (20.2)', 'Squid (19.2)'])
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' })
    const widths = ['Ceph version', 'Repository'].map(name => d.getByRole('combobox', { name }).closest('.MuiTextField-root')?.getAttribute('class'))
    expect(widths[0]).toBe(widths[1])
    fireEvent.click(await d.findByRole('button', { name: 'Install' }))
    await waitFor(() => expect(d.getByRole('button', { name: 'Next' })).toBeEnabled())
    expect(d.getAllByTestId('install-node').map(r => r.textContent)).toEqual(['pve1InstalledLog', 'pve3InstalledLog'])
    expect(d.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(posts()).toEqual([
      ['/api/v1/connections/c2/nodes/pve1/ceph/install', { version: 'tentacle', repository: 'no-subscription' }],
      ['/api/v1/connections/c2/nodes/pve3/ceph/install', { version: 'tentacle', repository: 'no-subscription' }],
    ])
  })

  it('keeps following the install under React StrictMode (effects mounted twice)', async () => {
    preflight = { nodes: [node('pve1', 'absent'), node('pve2', 'installed'), node('pve3', 'installed')], releases: ['tentacle'] }
    renderWithProviders(<StrictMode><CephDeployWizard open candidates={CANDIDATES} onClose={vi.fn()} onInitialized={vi.fn()} onOpenCluster={vi.fn()} /></StrictMode>)
    const d = within(screen.getByRole('dialog'))
    await d.findByText('pve3')
    fireEvent.click(d.getByRole('button', { name: 'Next' }))
    fireEvent.click(await d.findByRole('button', { name: 'Install' }))
    await waitFor(() => expect(d.getByRole('button', { name: 'Next' })).toBeEnabled())
  })

  it('picks up an install already under way instead of starting another, and starts once on a double click', async () => {
    preflight = { nodes: [node('pve1', 'absent'), node('pve2', 'absent'), node('pve3', 'installed')], releases: ['tentacle'] }
    installLog = { status: 'RUNNING', logs: 'unpacking ceph-mon' }
    let d = open()
    await d.findByText('pve3')
    fireEvent.click(d.getByRole('button', { name: 'Next' }))
    expect(await d.findAllByText('Installing…')).toHaveLength(2)
    expect(posts()).toEqual([])
    cleanup()
    installLog = { status: 'UNKNOWN', logs: '' }
    d = open()
    await d.findByText('pve3')
    fireEvent.click(d.getByRole('button', { name: 'Next' }))
    const start = await d.findByRole('button', { name: 'Install' })
    fireEvent.click(start)
    fireEvent.click(start)
    await waitFor(() => expect(posts()).toHaveLength(2))
    expect(posts().map(([u]) => u)).toEqual([
      '/api/v1/connections/c2/nodes/pve1/ceph/install',
      '/api/v1/connections/c2/nodes/pve2/ceph/install',
    ])
  })

  it('stops on a failed install and says to fix the repositories', async () => {
    preflight = { nodes: [node('pve1', 'absent'), node('pve2', 'installed'), node('pve3', 'installed')], releases: ['tentacle'] }
    installLog = { status: 'FAILED', logs: 'E: Failed to fetch https://enterprise.proxmox.com/debian/ceph-tentacle 401 Unauthorized' }
    const d = open()
    await d.findByText('pve3')
    fireEvent.click(d.getByRole('button', { name: 'Next' }))
    fireEvent.click(await d.findByRole('button', { name: 'Install' }))
    expect(await d.findByText(/an enterprise repository without a subscription answers 401/)).toBeInTheDocument()
    expect(d.getByRole('button', { name: 'Next' })).toBeDisabled()
  })

  it('refuses a cluster already initialized, and a node SSH cannot install on', async () => {
    preflight = { nodes: [node('pve1', 'initialized'), node('pve2', 'installed')], releases: ['tentacle'] }
    let d = open()
    expect(await d.findByText(/already initialized on this cluster/)).toBeInTheDocument()
    expect(d.getByRole('button', { name: 'Next' })).toBeDisabled()
    cleanup()
    preflight = { nodes: [node('pve1', 'absent', { ssh: 'missing-rule' }), node('pve2', 'installed'), node('pve3', 'installed')], releases: ['tentacle'] }
    d = open()
    expect(await d.findByRole('link', { name: 'Settings > SSH commands' })).toBeInTheDocument()
    expect(d.getByRole('button', { name: 'Next' })).toBeDisabled()
  })

  it('warns under three nodes', async () => {
    preflight = { nodes: [node('pve1', 'installed'), node('pve2', 'installed')], releases: ['tentacle'] }
    const d = open()
    expect(await d.findByText(/will not become healthy with fewer than 3 nodes/)).toBeInTheDocument()
    expect(d.getByRole('button', { name: 'Next' })).toBeEnabled()
  })

  it('reads an answer without nodes as an error, not as a crash', async () => {
    preflight = []
    const d = open()
    expect(await d.findByText('The nodes of this cluster could not be read.')).toBeInTheDocument()
    expect(d.getByRole('button', { name: 'Next' })).toBeDisabled()
  })

  it('creates an OSD on every free disk, with a DB device when one is picked, then the first pool', async () => {
    const d = await toOsdStep()
    // Every free disk is ticked: a new cluster has nothing else on them.
    const pve1 = within(d.getByTestId('osd-node-pve1'))
    expect(pve1.getAllByRole('checkbox', { name: /\/dev\// , checked: true })).toHaveLength(2)
    // The DB device is optional: a box to tick, the select only once ticked, what it is for in a tooltip.
    const dbBox = pve1.getByRole('checkbox', { name: 'Separate DB device' })
    expect(dbBox).not.toBeChecked()
    expect(pve1.queryByRole('combobox', { name: 'DB device' })).toBeNull()
    expect(pve1.getByLabelText(/faster disk \(SSD, NVMe\)/)).toBeInTheDocument()
    fireEvent.click(dbBox)
    // Ticked, it offers the last disk, so the first ones keep their OSD.
    expect(pve1.getByRole('combobox', { name: 'DB device' })).toHaveTextContent('/dev/sdc')
    await pickOption(pve1.getByRole('combobox', { name: 'DB device' }), /\/dev\/sdc/)
    // The DB disk holds no OSD of its own.
    expect(pve1.getAllByRole('checkbox', { name: /\/dev\// })).toHaveLength(1)
    fireEvent.click(d.getByRole('button', { name: 'Create 3 OSDs' }))

    expect(await d.findByRole('textbox', { name: 'Name' })).toHaveValue('vm-pool')
    expect(d.getByRole('heading', { name: 'Create the first pool' })).toBeInTheDocument()
    expect(osdPosts()).toEqual([
      ['pve1/ceph/osd', { dev: '/dev/sdb', dbDev: '/dev/sdc', encrypted: false }],
      ['pve2/ceph/osd', { dev: '/dev/sdb', encrypted: false }],
      ['pve3/ceph/osd', { dev: '/dev/sdb', encrypted: false }],
    ])
    expect(d.queryByText(/will not become healthy/)).toBeNull()

    fireEvent.click(d.getByRole('button', { name: 'Create pool' }))
    // What was made, one row each, ticked, the value set off from its label.
    expect(await d.findByRole('heading', { name: /^Ceph is running on / })).toBeInTheDocument()
    expect(d.getByTestId('done-osds')).toHaveTextContent('OSDs3 OSDs on 3 nodes')
    expect(d.getByTestId('done-pool')).toHaveTextContent('Poolvm-pool')
    expect(d.getByTestId('done-storage')).toHaveTextContent('Proxmox VE storagevm-pool')
    expect(within(d.getByTestId('done-osds')).getByTestId('done-tick')).toBeInTheDocument()
    expect(posts().at(-1)).toEqual(['/api/v1/connections/c2/ceph/pools', {
      name: 'vm-pool', size: 3, minSize: 2, allowSingleCopy: false, autoscale: 'on', application: 'rbd', addStorage: true,
    }])
  })

  it('leaves out an unticked disk and a node pveceph cannot run on, and warns when the OSDs sit on fewer hosts than the size', async () => {
    disks.pve3 = { disks: [disk('/dev/sdb')], journalDisks: [], ssh: 'missing-rule' }
    const d = await toOsdStep()
    const pve3 = within(d.getByTestId('osd-node-pve3'))
    expect(pve3.getByTestId('node-glyph')).toBeInTheDocument()
    expect(pve3.getByRole('link', { name: 'Settings > SSH commands' })).toBeInTheDocument()
    expect(pve3.getByRole('checkbox')).toBeDisabled()
    fireEvent.click(within(d.getByTestId('osd-node-pve1')).getByRole('checkbox', { name: /\/dev\/sdc/ }))
    fireEvent.click(d.getByRole('button', { name: 'Create 2 OSDs' }))

    expect(await d.findByText(/OSDs on 2 hosts: a pool of size 3 will not become healthy/)).toBeInTheDocument()
    expect(osdPosts().map(([u, b]) => [u, b.dev])).toEqual([['pve1/ceph/osd', '/dev/sdb'], ['pve2/ceph/osd', '/dev/sdb']])
  })

  it('stops on a failed OSD and, on retry, creates only what is left', async () => {
    let failOnce = true
    osdCreate = (node) => {
      if (node === 'pve2' && failOnce) {
        failOnce = false
        return json({ error: 'pveceph failed', code: 'PVECEPH_FAILED', output: 'device /dev/sdb is busy' }, 422)
      }
      return json({ data: { upid: `UPID:${node}:1:2:3:cephcreateosd:sdb:x:`, node } })
    }
    const d = await toOsdStep()
    fireEvent.click(within(d.getByTestId('osd-node-pve1')).getByRole('checkbox', { name: /\/dev\/sdc/ }))
    fireEvent.click(d.getByRole('button', { name: 'Create 3 OSDs' }))
    expect(await d.findByText(/device \/dev\/sdb is busy/)).toBeInTheDocument()
    expect(osdPosts().map(([u]) => u)).toEqual(['pve1/ceph/osd', 'pve2/ceph/osd'])
    // The state of each disk replaces its box: a green tick once created, a red cross on failure, no status text.
    const pve1 = within(d.getByTestId('osd-node-pve1'))
    expect(pve1.getByRole('img', { name: 'Created' })).toBeInTheDocument()
    expect(pve1.queryByRole('checkbox', { name: /\/dev\/sdb/ })).toBeNull()
    expect(pve1.queryByText('Created')).toBeNull()
    expect(within(d.getByTestId('osd-node-pve2')).getByRole('img', { name: 'Failed' })).toBeInTheDocument()

    fireEvent.click(d.getByRole('button', { name: 'Create 2 OSDs' }))
    await d.findByRole('button', { name: 'Create pool' })
    expect(osdPosts().map(([u]) => u)).toEqual(['pve1/ceph/osd', 'pve2/ceph/osd', 'pve2/ceph/osd', 'pve3/ceph/osd'])
  })

  it('finishes the setup of a cluster left without OSD, without checking or initializing it again', async () => {
    renderWithProviders(
      <CephDeployWizard open candidates={[]} resume={{ connId: 'c2', name: 'LAB', step: 'osd', nodes: ['pve1', 'pve2', 'pve3'], osdHosts: 0 }} onClose={vi.fn()} onInitialized={vi.fn()} onOpenCluster={vi.fn()} />,
    )
    const d = within(screen.getByRole('dialog'))
    expect(d.getByText('Finish the Ceph setup on LAB')).toBeInTheDocument()
    await d.findByTestId('osd-node-pve3')
    // The steps already behind this cluster are not offered again.
    expect(d.queryByText('Check')).toBeNull()
    expect(d.queryByText('Configure')).toBeNull()
    expect(fetchMock.mock.calls.map(([u]) => u)).not.toContain('/api/v1/connections/c2/ceph/preflight')
    fireEvent.click(d.getByRole('button', { name: 'Skip' }))
    expect(await d.findByRole('button', { name: 'Create pool' })).toBeInTheDocument()
    // No OSD anywhere yet: the pool would stay unhealthy.
    expect(d.getByText(/OSDs on 0 hosts: a pool of size 3 will not become healthy/)).toBeInTheDocument()
  })

  it('opens on the pool step for a cluster that has OSDs but no pool', async () => {
    renderWithProviders(
      <CephDeployWizard open candidates={[]} resume={{ connId: 'c2', name: 'LAB', step: 'pool', nodes: ['pve1', 'pve2', 'pve3'], osdHosts: 3 }} onClose={vi.fn()} onInitialized={vi.fn()} onOpenCluster={vi.fn()} />,
    )
    const d = within(screen.getByRole('dialog'))
    expect(d.getByRole('button', { name: 'Create pool' })).toBeInTheDocument()
    expect(d.queryByText(/will not become healthy/)).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('shows each node starting at once, starts them side by side, and holds the button meanwhile', async () => {
    preflight = { nodes: [node('pve1', 'absent'), node('pve2', 'absent'), node('pve3', 'installed')], releases: ['tentacle'] }
    // Each start runs pveceph over SSH: about 2.5 s per node, measured on the lab.
    const pending: Array<() => void> = []
    const started = new Set<string>()
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/connections/c2/ceph/preflight') return json({ data: preflight })
      const n = /\/nodes\/([^/]+)\//.exec(url)?.[1] ?? ''
      if (url.endsWith('/ceph/install') && init?.method === 'POST') return new Promise(resolve => pending.push(() => { started.add(n); resolve(json({ data: { started: true } })) }))
      if (url.endsWith('/ceph/install')) return json({ data: started.has(n) ? { status: 'RUNNING', logs: 'unpacking' } : { status: 'UNKNOWN', logs: '' } })
      throw new Error(`unexpected ${url}`)
    })
    const d = open()
    await d.findByText('pve3')
    fireEvent.click(d.getByRole('button', { name: 'Next' }))
    fireEvent.click(await d.findByRole('button', { name: 'Install' }))

    await waitFor(() => expect(pending).toHaveLength(2))
    expect(d.getAllByTestId('install-node').map(r => r.textContent)).toEqual(['pve1Starting…', 'pve2Starting…'])
    expect(d.getByRole('button', { name: 'Install' })).toBeDisabled()
    pending[0]()
    await waitFor(() => expect(d.getAllByTestId('install-node')[0]).toHaveTextContent('Installing…'))
    expect(d.getAllByTestId('install-node')[1]).toHaveTextContent('Starting…')
    pending[1]()
    await waitFor(() => expect(d.getAllByTestId('install-node')[1]).toHaveTextContent('Installing…'))
  })
})


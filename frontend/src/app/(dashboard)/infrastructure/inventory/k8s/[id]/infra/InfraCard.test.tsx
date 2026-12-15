import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import { InfraCard } from './InfraCard'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const detection = { csi: 'proxcenter', metallb: 'absent', kyverno: 'absent', gatekeeper: false, otherLb: null, serviceLb: false, defaultClass: 'proxmox-zfs-pool', csiVolumes: [], lbServices: 0, nodes: [{ name: 'cp', internalIP: '10.42.0.85' }] }
const info = (o: any = {}) => ({
  bricks: [{ brick: 'csi', status: 'installed', version: '0.5.17', error: null, options: { storages: ['ZFS-Pool'] }, updatedBy: 'a', updatedAt: '' }],
  detection, identity: { managed: true, pveUser: 'pxc-csi-lab@pve', tokenId: 'pxc-csi-lab@pve!csi', storages: ['ZFS-Pool'], vmids: [101] },
  eligibility: { vdcTenant: false, connectionId: 'k', unlinked: [], severalConnections: false },
  versions: { csi: '0.5.17', metallb: '0.16.2' }, drift: { acl: false }, subnetHint: '10.42.0.0/24', ...o,
})

function stub(body: any, extra: (url: string, init?: RequestInit) => any = () => null) {
  const f = vi.fn(async (url: string, init?: RequestInit) => extra(url, init) ?? { ok: true, status: 200, json: async () => body })
  vi.stubGlobal('fetch', f)
  return f
}

describe('InfraCard', () => {
  it('shows each brick with its state and version, and offers to install what is missing', async () => {
    stub(info())
    renderWithProviders(<InfraCard clusterId="c1" canManage />)
    expect(await screen.findByText('Installed')).toBeTruthy()
    expect(screen.getByText('chart 0.5.17')).toBeTruthy()
    // MetalLB and Kyverno.
    expect(screen.getAllByText('Not installed')).toHaveLength(2)
    expect(screen.getByRole('button', { name: /Install MetalLB/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Install Kyverno/ })).toBeTruthy()
    expect(screen.getByText(/about 90 times an hour/)).toBeTruthy()
    expect(screen.getByText(/can delete any disk of the chosen storages/)).toBeTruthy()
  })

  it('acts through icons named by their tooltip, not text buttons', async () => {
    stub(info({ drift: { acl: true } }))
    renderWithProviders(<InfraCard clusterId="c1" canManage />)
    const icons = {
      'Update the rights Proxmox CSI driver': 'ri-key-2-line',
      'Uninstall Proxmox CSI driver': 'ri-delete-bin-line',
      'Install MetalLB': 'ri-download-2-line',
    }
    for (const [name, icon] of Object.entries(icons)) {
      const b = await screen.findByRole('button', { name })
      expect(b.textContent).toBe('')
      expect(b.querySelector(`i.${icon}`)).toBeTruthy()
      fireEvent.mouseOver(b)
      expect((await screen.findByRole('tooltip')).textContent).toBe(name.replace(/ (Proxmox CSI driver|MetalLB)$/, ''))
      fireEvent.mouseOut(b)
      await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
    }
  })

  it('leaves what was installed by hand alone, and refuses the driver to a vDC cluster', async () => {
    stub(info({ bricks: [], detection: { ...detection, csi: 'absent', metallb: 'foreign', kyverno: 'foreign' }, identity: null, eligibility: { vdcTenant: true, connectionId: 'k', unlinked: [], severalConnections: false }, drift: null }))
    renderWithProviders(<InfraCard clusterId="c1" canManage />)
    // MetalLB and Kyverno.
    expect(await screen.findAllByText('Installed outside ProxCenter')).toHaveLength(2)
    expect(screen.getByText(/Not offered on a vDC cluster/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Install/ })).toBeNull()
    // A Kyverno installed by hand: its reports are read, it is never upgraded nor removed here.
    expect(screen.getByText(/its reports are shown, it is never upgraded nor removed here/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Uninstall Kyverno/ })).toBeNull()
  })

  it('does not offer Kyverno next to Gatekeeper, and says why', async () => {
    stub(info({ detection: { ...detection, gatekeeper: true } }))
    renderWithProviders(<InfraCard clusterId="c1" canManage />)
    expect(await screen.findByText(/OPA Gatekeeper runs on this cluster/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Install Kyverno/ })).toBeNull()
  })

  it('installs Kyverno with its replicas, a mirror for every image and the namespaces it never sees', async () => {
    const f = stub(info(), (url, init) => (init?.method === 'POST' ? { ok: true, status: 202, json: async () => ({ operationId: 'op1' }) } : null))
    renderWithProviders(<InfraCard clusterId="c1" canManage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Install Kyverno' }))
    expect(await screen.findByText('Install Kyverno')).toBeTruthy()
    expect(screen.getByText('reg.kyverno.io/kyverno/kyverno:v1.20.0')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Registry mirror'), { target: { value: 'https://bad' } })
    expect(screen.getByText(/without https/)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Install' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Registry mirror'), { target: { value: 'harbor.lab/kv' } })
    expect(screen.getByText('harbor.lab/kv/kyverno/kyverno:v1.20.0')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Install' }))
    await waitFor(() => expect(f.mock.calls.some(c => c[1]?.method === 'POST')).toBe(true))
    const body = JSON.parse(String(f.mock.calls.find(c => c[1]?.method === 'POST')![1]!.body))
    expect(body).toMatchObject({ brick: 'kyverno', options: { replicas: 1, mirror: 'harbor.lab/kv' } })
    expect(body.options.excluded).toEqual(expect.arrayContaining(['kube-system', 'kyverno', 'velero']))
    expect(body.options.excluded).not.toContain('default')
  })

  it('offers to update the rights when the node VMs changed', async () => {
    const f = stub(info({ drift: { acl: true } }), (url, init) => (url.endsWith('/infra/sync') && init?.method === 'POST' ? { ok: true, status: 200, json: async () => ({ labels: [], acl: { added: ['/vms/105'], removed: [] } }) } : null))
    renderWithProviders(<InfraCard clusterId="c1" canManage />)
    fireEvent.click(await screen.findByRole('button', { name: /Update the rights/ }))
    await waitFor(() => expect(f.mock.calls.some(c => String(c[0]).endsWith('/infra/sync'))).toBe(true))
  })

  it('refuses to uninstall the driver while volumes exist, and lists them', async () => {
    stub(info(), (url, init) => (init?.method === 'DELETE' ? { ok: false, status: 409, json: async () => ({ error: 'volumes_exist', volumes: [{ pv: 'p', namespace: 'shop', claim: 'db', size: '20Gi', storage: 'ZFS-Pool', volume: 'vm-9999-p' }] }) } : null))
    renderWithProviders(<InfraCard clusterId="c1" canManage />)
    fireEvent.click(await screen.findByRole('button', { name: /Uninstall Proxmox CSI driver/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Uninstall' }))
    expect(await screen.findByText(/Delete these volumes first/)).toBeTruthy()
    expect(screen.getByText(/shop\/db/)).toBeTruthy()
    // Asking again would be refused the same way.
    expect(screen.queryByRole('button', { name: 'Uninstall' })).toBeNull()
  })

  it('says why MetalLB cannot go in a cluster that already balances its own loads, instead of offering it', async () => {
    stub(info({ detection: { ...detection, serviceLb: true } }))
    renderWithProviders(<InfraCard clusterId="c1" canManage />)
    expect(await screen.findByText(/k3s runs its own ServiceLB/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Install MetalLB/ })).toBeNull()
    cleanup()
    stub(info({ detection: { ...detection, otherLb: 'kube-vip-cloud-provider' } }))
    renderWithProviders(<InfraCard clusterId="c1" canManage />)
    expect(await screen.findByText(/Another load balancer is installed \(kube-vip-cloud-provider\)/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Install MetalLB/ })).toBeNull()
  })

  it('offers the sync when a node VM moved to another Proxmox node, and shows the commands and the nodes it could not match', async () => {
    const f = stub(info({ drift: { acl: false, labels: true } }), (url, init) => (url.endsWith('/infra/sync') && init?.method === 'POST'
      ? { ok: true, status: 200, json: async () => ({ labels: ['cp'], acl: { commands: ["pveum acl modify /vms/105 --roles PxcCsi --users u@pve --tokens 'u@pve!k8s'"] }, unresolved: ['w1'] }) }
      : null))
    renderWithProviders(<InfraCard clusterId="c1" canManage />)
    expect(await screen.findByText(/moved to another Proxmox node/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Update the rights/ }))
    expect(await screen.findByText(/pveum acl modify \/vms\/105/)).toBeTruthy()
    expect(screen.getByText(/could not be matched to their VM now \(w1\)/)).toBeTruthy()
    expect(f.mock.calls.some(c => String(c[0]).endsWith('/infra/sync'))).toBe(true)
  })

  it('closes the uninstall window while the uninstall runs, and shows the brick uninstalling', async () => {
    let uninstalling = false
    stub(null, (url, init) => {
      if (init?.method === 'DELETE') { uninstalling = true; return { ok: true, status: 202, json: async () => ({ ok: true, pending: true, operationId: 'op9' }) } }
      return { ok: true, status: 200, json: async () => info(uninstalling ? { bricks: [{ brick: 'csi', status: 'uninstalling', version: '0.5.17', error: null, options: {}, updatedBy: 'a', updatedAt: '' }] } : {}) }
    })
    renderWithProviders(<InfraCard clusterId="c1" canManage />)
    fireEvent.click(await screen.findByRole('button', { name: /Uninstall Proxmox CSI driver/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Uninstall' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(await screen.findByText('Uninstalling')).toBeTruthy()
  })

  it('shows the state only, without actions, to a reader', async () => {
    stub(info())
    renderWithProviders(<InfraCard clusterId="c1" />)
    expect(await screen.findByText('Installed')).toBeTruthy()
    expect(screen.queryAllByRole('button')).toHaveLength(0)
  })
})

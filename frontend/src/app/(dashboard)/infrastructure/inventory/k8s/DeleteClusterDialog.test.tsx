import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import DeleteClusterDialog from './DeleteClusterDialog'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const deployed = { id: 'c1', name: 'lab', source: 'deployed' } as any
const vol = { pv: 'p', namespace: 'shop', claim: 'db', size: '20Gi', storage: 'ZFS-Pool', volume: 'vm-9999-p' }

function stub(del: () => { status: number; body: any }, volumes: any[] = []) {
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/infra/volumes')) return { ok: true, status: 200, json: async () => ({ volumes }) }
    const r = del()
    return { ok: r.status < 300, status: r.status, json: async () => r.body }
  })
  vi.stubGlobal('fetch', f)
  return f
}

describe('DeleteClusterDialog', () => {
  it('removes an imported cluster from ProxCenter only', async () => {
    const f = stub(() => ({ status: 200, body: { ok: true } }))
    const onDeleted = vi.fn()
    renderWithProviders(<DeleteClusterDialog cluster={{ id: 'c2', name: 'imp', source: 'imported' } as any} canProvision onClose={vi.fn()} onDeleted={onDeleted} />)
    expect(screen.queryByRole('checkbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(onDeleted).toHaveBeenCalled())
    expect(String(f.mock.calls[0][0])).toBe('/api/v1/k8s/clusters/c2')
  })

  it('lists the CSI volumes the VMs leave behind, and deletes them only when ticked', async () => {
    const f = stub(() => ({ status: 200, body: { ok: true } }), [vol])
    renderWithProviders(<DeleteClusterDialog cluster={deployed} canProvision onClose={vi.fn()} onDeleted={vi.fn()} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Also destroy/ }))
    expect(await screen.findByText(/1 volume of the CSI driver stays on the storage/)).toBeTruthy()
    expect(screen.getByText('shop/db')).toBeTruthy()
    const box = screen.getByRole('checkbox', { name: /Delete these volumes too/ }) as HTMLInputElement
    expect(box.checked).toBe(false)
    fireEvent.click(box)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(f.mock.calls.some(c => String(c[0]) === '/api/v1/k8s/clusters/c1?destroyNodes=true&deleteVolumes=true')).toBe(true))
  })

  it('shows what is left in Proxmox with the commands that remove it', async () => {
    stub(() => ({ status: 200, body: { ok: true, leftovers: { items: ['user pxc-csi-lab@pve'], commands: ['pveum user delete pxc-csi-lab@pve'] } } }))
    const onDeleted = vi.fn()
    renderWithProviders(<DeleteClusterDialog cluster={deployed} canProvision onClose={vi.fn()} onDeleted={onDeleted} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText('pveum user delete pxc-csi-lab@pve')).toBeTruthy()
    expect(onDeleted).toHaveBeenCalled()
  })

  it('names the VMs that could not be destroyed', async () => {
    stub(() => ({ status: 409, body: { results: [{ vmid: 101, status: 'error' }] } }))
    renderWithProviders(<DeleteClusterDialog cluster={deployed} canProvision onClose={vi.fn()} onDeleted={vi.fn()} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Also destroy/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText(/VMID: 101/)).toBeTruthy()
  })

  it('says when the CSI volumes could not be listed and may remain', async () => {
    stub(() => ({ status: 200, body: { ok: true, leftovers: { items: ['volumes_unknown'], commands: [] } } }))
    renderWithProviders(<DeleteClusterDialog cluster={deployed} canProvision onClose={vi.fn()} onDeleted={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText(/could not be listed: some may remain/)).toBeTruthy()
  })

  it('says when the relay bindings were left in the cluster, their command apart from Proxmox\'s', async () => {
    stub(() => ({ status: 200, body: { ok: true, leftovers: { items: ['relay_bindings'], commands: [], clusterCommands: ['kubectl delete clusterrolebinding,rolebinding --all-namespaces -l proxcenter.io/kubectl-relay=true'] } } }))
    renderWithProviders(<DeleteClusterDialog cluster={{ id: 'c2', name: 'imp', source: 'imported' } as any} canProvision onClose={vi.fn()} onDeleted={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText("The kubectl relay's bindings could not be deleted from the cluster.")).toBeTruthy()
    expect(screen.getByText(/Left in the cluster, remove with/)).toBeTruthy()
    expect(screen.getByText('kubectl delete clusterrolebinding,rolebinding --all-namespaces -l proxcenter.io/kubectl-relay=true')).toBeTruthy()
    expect(screen.queryByText(/Left in Proxmox/)).toBeNull()
  })
})

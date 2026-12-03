import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import { InstallBrickDialog } from './InstallBrickDialog'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const storages = { data: [
  { storage: 'ZFS-Pool', node: 'pve2', shared: false, enabled: true, content: ['images', 'rootdir'] },
  { storage: 'ceph', node: 'pve2', shared: true, enabled: true, content: ['images'] },
  { storage: 'local', node: 'pve2', shared: false, enabled: true, content: ['iso', 'vztmpl'] },
] }

function stub(install: (body: any) => { status: number; body: any }) {
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/connections/k/storage')) return { ok: true, status: 200, json: async () => storages }
    const r = install(JSON.parse(String(init?.body ?? '{}')))
    return { ok: r.status < 300, status: r.status, json: async () => r.body }
  })
  vi.stubGlobal('fetch', f)
  return f
}

describe('InstallBrickDialog', () => {
  it('proposes the storages that hold VM disks and installs the driver on those picked', async () => {
    const f = stub(() => ({ status: 202, body: { operationId: 'op1' } }))
    const onDone = vi.fn()
    renderWithProviders(<InstallBrickDialog open brick="csi" clusterId="c1" connectionId="k" defaultClass={null} subnetHint={null} onClose={vi.fn()} onDone={onDone} />)
    fireEvent.mouseDown(await screen.findByRole('combobox', { name: /Storages/ }))
    expect(screen.queryByRole('option', { name: 'local' })).toBeNull()
    fireEvent.click(await screen.findByRole('option', { name: /ceph/ }))
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Install' }))
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    const post = f.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'POST')!
    expect(String(post[0])).toBe('/api/v1/k8s/clusters/c1/infra')
    expect(JSON.parse(String((post[1] as RequestInit).body))).toEqual({ brick: 'csi', options: { storages: ['ceph'] } })
  })

  it('shows the pveum commands when the connection lacks the rights, then installs with a pasted token', async () => {
    let n = 0
    const f = stub(() => (n++ === 0 ? { status: 403, body: { error: 'pve_rights', missing: ['User.Modify'], commands: ['pveum user add pxc-csi-lab@pve'] } } : { status: 202, body: { operationId: 'op2', commands: ['pveum acl modify /storage/ceph'] } }))
    renderWithProviders(<InstallBrickDialog open brick="csi" clusterId="c1" connectionId="k" defaultClass={null} subnetHint={null} onClose={vi.fn()} onDone={vi.fn()} initialStorages={['ceph']} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Install' }))
    expect(await screen.findByText('pveum user add pxc-csi-lab@pve')).toBeTruthy()
    expect(screen.getByText(/User.Modify/)).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox', { name: /Use a token made by hand/ }))
    fireEvent.change(screen.getByLabelText(/Token ID/), { target: { value: 'me@pve!k8s' } })
    fireEvent.change(screen.getByLabelText(/Token secret/), { target: { value: 'pasted' } })
    fireEvent.click(screen.getByRole('button', { name: 'Install' }))
    expect(await screen.findByText('pveum acl modify /storage/ceph')).toBeTruthy()
    const second = JSON.parse(String((f.mock.calls.filter(c => (c[1] as RequestInit | undefined)?.method === 'POST')[1][1] as RequestInit).body))
    expect(second.options.pastedToken).toEqual({ tokenId: 'me@pve!k8s', secret: 'pasted' })
  })

  it('says what was already made in Proxmox when the identity stops halfway, and the error Proxmox gave', async () => {
    stub(() => ({ status: 502, body: { error: 'pve_error', missing: [], commands: ['pveum user token add pxc-csi-lab-c0ffee@pve csi --privsep 1'], partial: ['user pxc-csi-lab-c0ffee@pve'], pveError: 'PVE 500 boom' } }))
    renderWithProviders(<InstallBrickDialog open brick="csi" clusterId="c1" connectionId="k" defaultClass={null} subnetHint={null} onClose={vi.fn()} onDone={vi.fn()} initialStorages={['ceph']} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Install' }))
    expect(await screen.findByText(/Proxmox answered with an error: PVE 500 boom/)).toBeTruthy()
    expect(screen.getByText(/Already made in Proxmox: user pxc-csi-lab-c0ffee@pve/)).toBeTruthy()
    expect(screen.getByText('pveum user token add pxc-csi-lab-c0ffee@pve csi --privsep 1')).toBeTruthy()
  })

  it('takes a MetalLB range with the subnet prefilled, and says why a range is refused', async () => {
    stub(() => ({ status: 400, body: { error: 'range_conflict', reason: 'reserved', address: '10.42.0.85' } }))
    renderWithProviders(<InstallBrickDialog open brick="metallb" clusterId="c1" connectionId="k" defaultClass={null} subnetHint="10.42.0.0/24" onClose={vi.fn()} onDone={vi.fn()} />)
    expect((screen.getByLabelText(/Node subnet/) as HTMLInputElement).value).toBe('10.42.0.0/24')
    fireEvent.change(screen.getByLabelText(/Address range/), { target: { value: '10.42.0.80-10.42.0.90' } })
    fireEvent.click(screen.getByRole('button', { name: 'Install' }))
    expect(await screen.findByText(/holds a used address \(10.42.0.85\)/)).toBeTruthy()
  })
})

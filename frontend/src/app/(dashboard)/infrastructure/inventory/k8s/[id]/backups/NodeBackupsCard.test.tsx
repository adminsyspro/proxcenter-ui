import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { renderWithProviders, screen, within } from '@/__tests__/setup/renderWithProviders'

const rbac = vi.hoisted(() => ({ clusterWide: true, backups: true }))
vi.mock('@/contexts/RBACContext', () => ({
  useRBAC: () => ({ loading: false, hasPermission: (p: string) => (p === 'backup.view' ? rbac.backups : false), hasPermissionOn: () => rbac.clusterWide }),
}))

import { NodeBackupsCard } from './NodeBackupsCard'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  rbac.clusterWide = true
  rbac.backups = true
})

const vm = (vmid: number, status: string | null = 'running') => ({ connectionId: 'c1', connectionName: 'PVE-PROD', pveNode: 'pve3', vmid, name: `n-${vmid}`, type: 'qemu', status })
const report = (over: Record<string, unknown> = {}) => ({
  nodes: [
    { node: 'cp-1', vm: vm(9601), coverage: { covered: true, jobIds: ['daily'] }, latest: { at: new Date(Date.now() - 2 * 3600_000).toISOString(), pbs: 'PBS-LAB', verified: true } },
    { node: 'w-1', vm: vm(9602, 'stopped'), coverage: { covered: false, reason: 'excluded', jobIds: ['daily'] }, latest: null },
    { node: 'w-2', vm: vm(9603), coverage: { covered: false, reason: 'opted_out', jobIds: [] }, latest: null },
    { node: 'w-3', vm: null, unmatched: 'no_match', coverage: null, latest: null },
  ],
  pending: false, excludeTag: 'no-backup', csiVolumes: 2, ...over,
})
const stub = (body: unknown, ok = true) => {
  const f = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok, status: ok ? 200 : 500, json: async () => body }))
  vi.stubGlobal('fetch', f)
  return f
}

describe('NodeBackupsCard', () => {
  it('shows each node VM in a table: its job or why none covers it, and its latest PBS point', async () => {
    const f = stub(report())
    renderWithProviders(<NodeBackupsCard clusterId='k1' />)
    const rows = await screen.findAllByTestId('node-backup-row')
    expect(rows).toHaveLength(4)
    expect(screen.getAllByRole('columnheader').map(h => h.textContent)).toEqual(['Node', 'Proxmox VM', 'Backup job', 'Latest backup'])
    expect(screen.getByText('1 of 3 covered')).toBeTruthy()
    const cp = within(rows[0])
    expect(cp.getByText('cp-1')).toBeTruthy()
    expect(cp.getByText('Covered')).toBeTruthy()
    expect(cp.getByText('Job daily')).toBeTruthy()
    expect(cp.getByText(/ago|yesterday|today|in /)).toBeTruthy()
    expect(cp.getByText('Verified')).toBeTruthy()
    expect(within(rows[1]).getByText('Not covered')).toBeTruthy()
    expect(within(rows[1]).getByText('Excluded from job daily')).toBeTruthy()
    expect(within(rows[1]).getByText('Never')).toBeTruthy()
    expect(within(rows[2]).getByText('Left out')).toBeTruthy()
    expect(within(rows[2]).getByText('Tag no-backup')).toBeTruthy()
    expect(within(rows[3]).getByText('No Proxmox VM')).toBeTruthy()
    // The Proxmox node and the VM with their icons, as in the inventory tree; the VM's state on its icon.
    const place = within(rows[0]).getByTestId('node-backup-vm')
    expect(place.textContent).toBe('pve39601')
    expect(place.querySelector('img[src*="proxmox-logo"]')).toBeTruthy()
    expect(place.querySelector('i.ri-computer-fill')).toBeTruthy()
    expect(within(rows[1]).getByTestId('node-backup-vm').innerHTML).not.toBe(place.innerHTML.replace('9601', '9602'))
    expect(screen.getByTestId('node-backups-scope').getAttribute('aria-label')).toMatch(/system and etcd included.*2 persistent volumes are not in them.*backup=0/)
    expect(f.mock.calls[0][0]).toBe('/api/v1/k8s/clusters/k1/node-backups')
  })

  it('says only what the backups hold when no Proxmox CSI volume exists', async () => {
    stub(report({ csiVolumes: 0 }))
    renderWithProviders(<NodeBackupsCard clusterId='k1' />)
    await screen.findAllByTestId('node-backup-row')
    expect(screen.getByTestId('node-backups-scope').getAttribute('aria-label')).toBe('The Proxmox backup jobs copy the node VMs, the system and etcd included.')
  })

  it('says the PBS backups are being read while the cache warms up', async () => {
    stub(report({ pending: true }))
    renderWithProviders(<NodeBackupsCard clusterId='k1' />)
    expect((await screen.findAllByText('Reading the PBS backups…')).length).toBe(2)
  })

  it('is hidden, and asks nothing, without the whole cluster or the backups right', async () => {
    for (const set of [() => { rbac.clusterWide = false }, () => { rbac.clusterWide = true; rbac.backups = false }]) {
      set()
      const f = stub(report())
      const { container } = renderWithProviders(<NodeBackupsCard clusterId='k1' />)
      expect(container.textContent).toBe('')
      expect(f).not.toHaveBeenCalled()
      cleanup()
    }
  })

  it('says when the state could not be read', async () => {
    stub(null, false)
    renderWithProviders(<NodeBackupsCard clusterId='k1' />)
    expect(await screen.findByText('The backup state could not be read.')).toBeTruthy()
  })
})

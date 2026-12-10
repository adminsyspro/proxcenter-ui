import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'

vi.mock('./NodeBackupsCard', () => ({ NodeBackupsCard: () => <div data-testid='node-backups' /> }))
vi.mock('./EtcdSnapshotsSection', () => ({ EtcdSnapshotsSection: () => <div data-testid='etcd-section' /> }))
vi.mock('./VeleroTab', () => ({ VeleroTab: () => <div data-testid='velero-tab' /> }))

import { BackupStorageTab } from './BackupStorageTab'
import { BackupsView } from './BackupsView'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const used = { id: 'b1', name: 'Lab SeaweedFS', endpoint: '10.42.0.175:9000', bucket: 'k8s-backups', folder: 'proxcenter', region: '', insecure: true, skipTlsVerify: false, accessKey: 'AK', createdAt: '', updatedAt: '', clusters: ['helm-recette'] }
const free = { ...used, id: 'b2', name: 'OVH', endpoint: 's3.gra.io.cloud.ovh.net', bucket: 'pxc', folder: '', insecure: false, clusters: [] }

type Reply = { status: number; body: unknown }
function stub(targets: unknown[], writes: Record<string, Reply> = {}) {
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (method === 'GET') return { ok: true, status: 200, json: async () => ({ targets }) }
    const r = writes[`${method} ${url}`] ?? { status: 200, body: {} }
    return { ok: r.status < 400, status: r.status, json: async () => r.body }
  })
  vi.stubGlobal('fetch', f)
  return f
}
const calls = (f: ReturnType<typeof stub>, method: string, url: string) =>
  f.mock.calls.filter(([u, i]) => u === url && (i as RequestInit | undefined)?.method === method).map(([, i]) => JSON.parse(String((i as RequestInit).body ?? 'null')))
const field = (dialog: HTMLElement, label: string) => within(dialog).getByLabelText(label) as HTMLInputElement

describe('BackupStorageTab', () => {
  it('lists the storages with the clusters using each, and offers no delete for one in use', async () => {
    stub([used, free])
    renderWithProviders(<BackupStorageTab />)
    const rows = await screen.findAllByTestId('backup-storage-row')
    expect(rows.map(r => r.textContent)).toEqual([
      expect.stringMatching(/Lab SeaweedFS.*10\.42\.0\.175:9000.*HTTP.*k8s-backups\/proxcenter.*helm-recette/),
      expect.stringMatching(/OVH.*s3\.gra\.io\.cloud\.ovh\.net.*pxc.*No cluster/),
    ])
    expect((within(rows[0]).getByRole('button', { name: 'Delete' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(rows[1]).getByRole('button', { name: 'Delete' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('changes a storage after its test, keeping the stored key, and says which clusters got it', async () => {
    const f = stub([used], {
      'POST /api/v1/k8s/backup-targets/test': { status: 200, body: { ok: true } },
      'PATCH /api/v1/k8s/backup-targets/b1': { status: 200, body: { target: { ...used, accessKey: 'AK2' }, clusters: { updated: ['helm-recette'], failed: [] } } },
    })
    renderWithProviders(<BackupStorageTab />)
    fireEvent.click(within((await screen.findAllByTestId('backup-storage-row'))[0]).getByRole('button', { name: 'Change' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toMatch(/Used by helm-recette: they get the change at once/)
    expect(field(dialog, 'Endpoint').value).toBe('10.42.0.175:9000')
    expect(field(dialog, 'Secret key').value).toBe('')
    expect(dialog.textContent).toMatch(/Leave empty to keep the current key/)
    fireEvent.change(field(dialog, 'Access key'), { target: { value: 'AK2' } })
    expect((within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Test' }))
    await waitFor(() => expect((within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false))
    expect(calls(f, 'POST', '/api/v1/k8s/backup-targets/test')[0]).toMatchObject({ id: 'b1', accessKey: 'AK2', secretKey: '' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Storage Lab SeaweedFS saved, and written again in helm-recette.')).toBeTruthy()
    expect(calls(f, 'PATCH', '/api/v1/k8s/backup-targets/b1')[0]).toMatchObject({ accessKey: 'AK2', secretKey: '' })
  })

  it('warns that moving a storage in use leaves the copied snapshots behind, and names the clusters out of reach', async () => {
    stub([used], {
      'POST /api/v1/k8s/backup-targets/test': { status: 200, body: { ok: true } },
      'PATCH /api/v1/k8s/backup-targets/b1': { status: 200, body: { target: used, clusters: { updated: [], failed: ['helm-recette'] } } },
    })
    renderWithProviders(<BackupStorageTab />)
    fireEvent.click(within((await screen.findAllByTestId('backup-storage-row'))[0]).getByRole('button', { name: 'Change' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).queryByTestId('target-moved')).toBeNull()
    fireEvent.change(field(dialog, 'Folder'), { target: { value: 'elsewhere' } })
    expect(within(dialog).getByTestId('target-moved').textContent).toMatch(/no longer listed or restorable/)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Test' }))
    await waitFor(() => expect((within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/helm-recette did not answer: apply their snapshot settings again/)).toBeTruthy()
  })

  it('deletes a storage no cluster uses after a confirmation that keeps the bucket', async () => {
    const f = stub([used, free], { 'DELETE /api/v1/k8s/backup-targets/b2': { status: 200, body: { deleted: true } } })
    renderWithProviders(<BackupStorageTab />)
    fireEvent.click(within((await screen.findAllByTestId('backup-storage-row'))[1]).getByRole('button', { name: 'Delete' }))
    expect((await screen.findByTestId('delete-storage')).textContent).toMatch(/nothing is deleted in the bucket/)
    expect(calls(f, 'DELETE', '/api/v1/k8s/backup-targets/b2')).toEqual([])
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText('Storage OVH deleted.')).toBeTruthy()
    expect(f.mock.calls.some(([u, i]) => u === '/api/v1/k8s/backup-targets/b2' && (i as RequestInit)?.method === 'DELETE')).toBe(true)
  })

  it('adds a storage from an empty list', async () => {
    stub([], {
      'POST /api/v1/k8s/backup-targets/test': { status: 200, body: { ok: true } },
      'POST /api/v1/k8s/backup-targets': { status: 201, body: { target: free } },
    })
    renderWithProviders(<BackupStorageTab />)
    expect(await screen.findByText('No storage yet.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Add a storage' }))
    const dialog = await screen.findByRole('dialog')
    for (const [label, value] of [['Name', 'OVH'], ['Endpoint', 's3.gra.io.cloud.ovh.net'], ['Bucket', 'pxc'], ['Access key', 'AK'], ['Secret key', 'SK']]) {
      fireEvent.change(field(dialog, label), { target: { value } })
    }
    fireEvent.click(within(dialog).getByRole('button', { name: 'Test' }))
    await waitFor(() => expect((within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Storage OVH added.')).toBeTruthy()
  })
})

describe('BackupsView', () => {
  it('shows the backups, the snapshots and, for whoever manages Kubernetes, the storage in tabs', async () => {
    stub([used])
    renderWithProviders(<BackupsView clusterId='c1' clusterName='helm-recette' canManageStorage />)
    expect(screen.getByTestId('node-backups')).toBeTruthy()
    expect(screen.getAllByRole('tab').map(x => x.textContent)).toEqual(['Backups', 'Snapshots', 'Applications', 'Storage'])
    fireEvent.click(screen.getByRole('tab', { name: 'Snapshots' }))
    expect(screen.getByTestId('etcd-section')).toBeTruthy()
    expect(screen.queryByTestId('node-backups')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Storage' }))
    expect(await screen.findByTestId('backup-storage')).toBeTruthy()
    cleanup()

    renderWithProviders(<BackupsView clusterId='c1' clusterName='helm-recette' />)
    expect(screen.getAllByRole('tab').map(x => x.textContent)).toEqual(['Backups', 'Snapshots', 'Applications'])
  })
})

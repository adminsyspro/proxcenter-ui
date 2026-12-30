import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'

vi.mock('@/components/profile/TwoFactorReauthDialog', () => ({
  default: ({ open, onConfirm }: { open: boolean; onConfirm: (c: { password?: string; totpCode: string }) => void }) =>
    (open ? <button onClick={() => onConfirm({ password: 'pw', totpCode: '123456' })}>confirm both factors</button> : null),
}))

import { EtcdSnapshotsSection } from './EtcdSnapshotsSection'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const BASE = '/api/v1/k8s/clusters/c1/etcd'
const target = { id: 'b1', name: 'Lab MinIO', endpoint: 'minio.lab:9000', bucket: 'k8s-backups', region: '', folder: 'proxcenter', insecure: true, skipTlsVerify: false, accessKey: 'AK', createdAt: '', updatedAt: '' }
const hour = (h: number) => new Date(Date.now() - h * 3600_000).toISOString()
const state = (over: Record<string, unknown> = {}) => ({
  supported: true, distro: 'k3s', defaults: { scheduleCron: '0 */12 * * *', retention: 5, s3Retention: 10 }, schedules: ['0 */6 * * *', '0 */12 * * *', '0 0 * * *'],
  canManage: true, canRestore: true, canDelete: true, busy: false, firstServer: 'srv-1', operation: null, snapshotsError: null,
  settings: { scheduleCron: '0 */6 * * *', retention: 5, s3Retention: 10, target, updatedAt: '' },
  snapshots: [
    { id: 'l1', name: 'pxc-manual-srv-1-1765', node: 'srv-1', location: 'local', size: 4_400_000, createdAt: hour(1), ready: true, error: null },
    { id: 'l2', name: 'etcd-snapshot-srv-2-1765', node: 'srv-2', location: 'local', size: 4_400_000, createdAt: hour(2), ready: true, error: null },
    { id: 's1', name: 'etcd-snapshot-srv-1-1764', node: 'srv-1', location: 's3', size: 4_400_000, createdAt: hour(3), ready: true, error: null },
  ],
  ...over,
})

type Reply = { status: number; body: unknown }
function stub(get: unknown, writes: Record<string, Reply> = {}) {
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (method === 'GET') return { ok: true, status: 200, json: async () => (url === '/api/v1/k8s/backup-targets' ? { targets: [target] } : get) }
    const r = writes[`${method} ${url}`] ?? { status: 200, body: {} }
    return { ok: r.status < 400, status: r.status, json: async () => r.body }
  })
  vi.stubGlobal('fetch', f)
  return f
}
const calls = (f: ReturnType<typeof stub>, method: string, url: string) =>
  f.mock.calls.filter(([u, i]) => u === url && (i as RequestInit | undefined)?.method === method).map(([, i]) => JSON.parse(String((i as RequestInit).body ?? 'null')))
const show = () => renderWithProviders(<EtcdSnapshotsSection clusterId='c1' clusterName='helm-recette' />)

describe('EtcdSnapshotsSection', () => {
  it('says why a cluster has no etcd snapshots here', async () => {
    stub(state({ supported: false, reason: 'imported' }))
    show()
    expect((await screen.findByTestId('etcd-unsupported')).textContent).toMatch(/imported/)
    expect(screen.queryByRole('button', { name: 'Take a snapshot' })).toBeNull()
  })

  it('lists the snapshots and lets restore only what the first server or S3 holds', async () => {
    stub(state())
    show()
    const rows = await screen.findAllByTestId('etcd-snapshot-row')
    expect(rows).toHaveLength(3)
    expect(screen.getByTestId('etcd-summary').textContent).toBe('Every 6 hours · 5 kept per server · S3: Lab MinIO')
    expect(within(rows[0]).getByText('On the server')).toBeTruthy()
    expect(within(rows[2]).getByText('S3')).toBeTruthy()
    const restore = (r: HTMLElement) => within(r).getByRole('button', { name: 'Restore' }) as HTMLButtonElement
    expect(restore(rows[0]).disabled).toBe(false)
    expect(restore(rows[1]).disabled).toBe(true)
    expect(restore(rows[2]).disabled).toBe(false)
  })

  it('takes a snapshot only once confirmed, on S3 too by default when the cluster has a target', async () => {
    const f = stub(state({ operation: { phase: 'etcd-snapshot', running: false, progress: 100, error: null } }), { [`POST ${BASE}/snapshot`]: { status: 202, body: { started: true } } })
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Take a snapshot' }))
    const dialog = await screen.findByTestId('take-snapshot')
    expect(calls(f, 'POST', `${BASE}/snapshot`)).toEqual([])
    expect(dialog.textContent).toMatch(/The snapshot is taken on srv-1/)
    expect(dialog.textContent).toMatch(/kept, on the server and on S3, until you delete it/)
    expect((within(dialog).getByRole('radio', { name: 'On srv-1 and in S3 (Lab MinIO)' }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Take a snapshot' }))
    expect(await screen.findByText('Snapshot saved on srv-1 and copied to S3.')).toBeTruthy()
    expect(calls(f, 'POST', `${BASE}/snapshot`)).toEqual([{ s3: true }])
  })

  it('keeps a snapshot on the server when chosen, or when the cluster has no S3 target', async () => {
    const f = stub(state({ operation: { phase: 'etcd-snapshot', running: false, progress: 100, error: null } }), { [`POST ${BASE}/snapshot`]: { status: 202, body: { started: true } } })
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Take a snapshot' }))
    const dialog = await screen.findByTestId('take-snapshot')
    fireEvent.click(within(dialog).getByRole('radio', { name: 'On srv-1 only' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Take a snapshot' }))
    expect(await screen.findByText('Snapshot saved on srv-1.')).toBeTruthy()
    expect(calls(f, 'POST', `${BASE}/snapshot`)).toEqual([{ s3: false }])
    cleanup()

    stub(state({ settings: null }))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Take a snapshot' }))
    const bare = await screen.findByTestId('take-snapshot')
    expect((within(bare).getByRole('radio', { name: 'On srv-1 only' }) as HTMLInputElement).checked).toBe(true)
    expect((within(bare).getByRole('radio', { name: 'On the server and in S3' }) as HTMLInputElement).disabled).toBe(true)
    expect(bare.textContent).toMatch(/No S3 target is set/)
  })

  it('follows a snapshot under way, and says it failed under the operation without a success', async () => {
    stub(state({ busy: true, operation: { phase: 'etcd-snapshot', running: true, progress: 10, error: null } }))
    show()
    expect((await screen.findByTestId('etcd-operation')).textContent).toMatch(/Taking the snapshot/)
    expect((screen.getByRole('button', { name: 'Take a snapshot' }) as HTMLButtonElement).disabled).toBe(true)
    cleanup()

    stub(state({ operation: { phase: 'etcd-snapshot', running: false, progress: 100, error: 'etcd snapshot failed: on srv-1: exit 1' } }), { [`POST ${BASE}/snapshot`]: { status: 202, body: { started: true } } })
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Take a snapshot' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Take a snapshot' }))
    await waitFor(() => expect(screen.queryByTestId('take-snapshot')).toBeNull())
    expect((await screen.findByTestId('etcd-operation-error')).textContent).toMatch(/The snapshot failed: etcd snapshot failed/)
    expect(screen.queryByText(/Snapshot saved/)).toBeNull()
  })

  it('says in the dialog why a snapshot failed, and cancels without taking one', async () => {
    const f = stub(state(), { [`POST ${BASE}/snapshot`]: { status: 409, body: { error: 'no_target' } } })
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Take a snapshot' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Take a snapshot' }))
    expect(await screen.findByText('This cluster has no S3 target: add one in the settings.')).toBeTruthy()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByTestId('take-snapshot')).toBeNull())
    expect(calls(f, 'POST', `${BASE}/snapshot`)).toHaveLength(1)
  })

  it('shows an operation under way, and offers nothing meanwhile', async () => {
    stub(state({ busy: true, operation: { phase: 'etcd-restore', running: true, progress: 35, error: null } }))
    show()
    expect((await screen.findByTestId('etcd-operation')).textContent).toMatch(/Restoring: the cluster is stopped/)
    expect((screen.getByRole('button', { name: 'Take a snapshot' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Settings' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('offers only the list to whoever cannot manage the cluster', async () => {
    stub(state({ canManage: false, canRestore: false }))
    show()
    await screen.findAllByTestId('etcd-snapshot-row')
    expect(screen.queryByRole('button', { name: 'Take a snapshot' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull()
  })

  it('applies the settings, with the restart said first', async () => {
    const f = stub(state({ settings: null }), { [`PUT ${BASE}`]: { status: 202, body: { status: 'scaling' } } })
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }))
    expect((await screen.findByTestId('etcd-restart-warning')).textContent).toMatch(/restarts the cluster's servers one by one/)
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(calls(f, 'PUT', BASE)).toEqual([{ scheduleCron: '0 */12 * * *', retention: 5, s3Retention: 10, targetId: null }]))
  })

  it('declares a target only once its keys opened the bucket', async () => {
    const created = { ...target, id: 'b2', name: 'OVH' }
    const f = stub(state({ settings: null }), {
      'POST /api/v1/k8s/backup-targets/test': { status: 200, body: { ok: true } },
      'POST /api/v1/k8s/backup-targets': { status: 201, body: { target: created } },
    })
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }))
    fireEvent.mouseDown(await screen.findByRole('combobox', { name: 'Copy to S3' }))
    fireEvent.click(await screen.findByRole('option', { name: /New S3 target/ }))
    const form = within(await screen.findByTestId('backup-target-form'))
    for (const [label, value] of [['Name', 'OVH'], ['Endpoint', 's3.gra.io.cloud.ovh.net'], ['Bucket', 'k8s-backups'], ['Access key', 'AK'], ['Secret key', 'SK']]) {
      fireEvent.change(form.getByLabelText(label), { target: { value } })
    }
    expect((form.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(form.getByRole('button', { name: 'Test' }))
    expect(await form.findByText('The keys open the bucket.')).toBeTruthy()
    fireEvent.click(form.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByTestId('backup-target-form')).toBeNull())
    expect(calls(f, 'POST', '/api/v1/k8s/backup-targets')[0]).toMatchObject({ name: 'OVH', endpoint: 's3.gra.io.cloud.ovh.net', secretKey: 'SK' })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(calls(f, 'PUT', BASE)[0]).toMatchObject({ targetId: 'b2' }))
  })

  it('restores after the name typed again and both factors', async () => {
    const f = stub(state(), { [`POST ${BASE}/restore`]: { status: 202, body: { status: 'scaling' } } })
    show()
    const rows = await screen.findAllByTestId('etcd-snapshot-row')
    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Restore' }))
    expect((await screen.findByTestId('restore-effects')).textContent).toMatch(/Everything changed in the cluster since this snapshot is lost/)
    const go = screen.getByRole('button', { name: 'Restore' }) as HTMLButtonElement
    expect(go.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Type helm-recette to confirm'), { target: { value: 'helm-recette' } })
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
    fireEvent.click(screen.getByText('confirm both factors'))
    await waitFor(() => expect(calls(f, 'POST', `${BASE}/restore`)).toEqual([{ snapshot: 'l1', confirm: 'helm-recette', password: 'pw', totpCode: '123456' }]))
  })

  it('deletes a snapshot from its icon, after saying which copy goes', async () => {
    const f = stub(state(), { [`DELETE ${BASE}/snapshot?id=s1`]: { status: 200, body: { deleted: true } } })
    show()
    const rows = await screen.findAllByTestId('etcd-snapshot-row')
    fireEvent.click(within(rows[2]).getByRole('button', { name: 'Delete' }))
    expect((await screen.findByTestId('delete-snapshot')).textContent).toMatch(/The copy on S3 is deleted/)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText('Snapshot deleted.')).toBeTruthy()
    expect(f.mock.calls.some(([u, i]) => u === `${BASE}/snapshot?id=s1` && (i as RequestInit)?.method === 'DELETE')).toBe(true)
  })

  it('offers no delete without the right', async () => {
    stub(state({ canDelete: false }))
    show()
    await screen.findAllByTestId('etcd-snapshot-row')
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
  })

  const rebuild = { allowed: true, nodes: [{ name: 'srv-1', vmid: 101, role: 'server' }, { name: 'agt-1', vmid: 201, role: 'agent' }] }
  const s3Only = [{ id: 's3obj-etcd-snapshot-srv-1-1764', name: 'etcd-snapshot-srv-1-1764', node: 'srv-1', location: 's3', size: 4_400_000, createdAt: hour(3), ready: true, error: null }]

  it('lists the S3 copies when the cluster does not answer, and offers only a rebuild onto new nodes', async () => {
    stub(state({ name: 'helm-recette', snapshots: null, snapshotsError: 'unreachable', s3Snapshots: s3Only, rebuild }))
    renderWithProviders(<EtcdSnapshotsSection clusterId='c1' clusterName='' />)
    const rows = await screen.findAllByTestId('etcd-snapshot-row')
    expect(rows).toHaveLength(1)
    expect(screen.getByText(/the cluster can be rebuilt on new nodes from one of them/)).toBeTruthy()
    // Neither the restore in place nor a delete: both go through the cluster.
    expect(within(rows[0]).queryByRole('button', { name: 'Restore' })).toBeNull()
    expect(within(rows[0]).queryByRole('button', { name: 'Delete' })).toBeNull()
    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Restore on new nodes' }))
    // The registered name, even though the cluster gave none.
    expect(await screen.findByText('Restore helm-recette on new nodes')).toBeTruthy()
  })

  it('rebuilds onto new nodes from an S3 copy, the VMs replaced listed, after the name typed again and both factors', async () => {
    const f = stub(state({ rebuild }), { [`POST ${BASE}/rebuild`]: { status: 202, body: { status: 'scaling' } } })
    show()
    const rows = await screen.findAllByTestId('etcd-snapshot-row')
    // Only an S3 copy can be: a local one is gone with the nodes.
    expect(within(rows[0]).queryByRole('button', { name: 'Restore on new nodes' })).toBeNull()
    fireEvent.click(within(rows[2]).getByRole('button', { name: 'Restore on new nodes' }))
    expect((await screen.findByTestId('restore-effects')).textContent).toMatch(/The cluster's 2 VMs are destroyed and created again from its template/)
    expect(screen.getByTestId('rebuild-vms').textContent).toBe('VM 101 srv-1 (server)VM 201 agt-1 (agent)')
    fireEvent.change(screen.getByLabelText('Type helm-recette to confirm'), { target: { value: 'helm-recette' } })
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild' }))
    fireEvent.click(screen.getByText('confirm both factors'))
    await waitFor(() => expect(calls(f, 'POST', `${BASE}/rebuild`)).toEqual([{ snapshot: 'etcd-snapshot-srv-1-1764', confirm: 'helm-recette', password: 'pw', totpCode: '123456' }]))
    expect(calls(f, 'POST', `${BASE}/restore`)).toEqual([])
  })

  it('says why a rebuild was refused', async () => {
    stub(state({ rebuild }), { [`POST ${BASE}/rebuild`]: { status: 409, body: { error: 'workers_not_changeable' } } })
    show()
    const rows = await screen.findAllByTestId('etcd-snapshot-row')
    fireEvent.click(within(rows[2]).getByRole('button', { name: 'Restore on new nodes' }))
    fireEvent.change(await screen.findByLabelText('Type helm-recette to confirm'), { target: { value: 'helm-recette' } })
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild' }))
    fireEvent.click(screen.getByText('confirm both factors'))
    expect(await screen.findByText(/deployed before its join tokens were kept/)).toBeTruthy()
  })

  it('offers no rebuild without the right, and says when the S3 copies could not be read either', async () => {
    stub(state({ snapshots: null, snapshotsError: 'unreachable', s3Snapshots: null, s3Error: 'auth_failed', rebuild: { allowed: false, nodes: [] } }))
    show()
    expect(await screen.findByTestId('etcd-s3-error')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Restore on new nodes' })).toBeNull()
  })
})

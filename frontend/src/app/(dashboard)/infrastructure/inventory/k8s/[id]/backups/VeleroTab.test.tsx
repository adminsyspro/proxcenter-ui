import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'

import { VeleroTab } from './VeleroTab'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const BASE = '/api/v1/k8s/clusters/c1/velero'
const target = { id: 'b1', name: 'Lab SeaweedFS', endpoint: 's3.lab:9000', bucket: 'k8s', region: '', folder: 'proxcenter', insecure: true, skipTlsVerify: false, accessKey: 'AK', createdAt: '', updatedAt: '' }
const hour = (h: number) => new Date(Date.now() - h * 3600_000).toISOString()
const installed = (over: Record<string, unknown> = {}) => ({
  present: 'proxcenter', ready: true, version: 'v1.18.2', location: { phase: 'Available', message: null },
  settings: { status: 'installed', operationId: 'op-1', error: null, target, updatedAt: '' },
  backups: [
    { name: 'pxc-20261211-090000', phase: 'Completed', namespaces: ['shop'], startedAt: hour(1), completedAt: hour(1), expiresAt: null, errors: 0, warnings: 0, itemsDone: 12, itemsTotal: 12, schedule: null },
    { name: 'pxc-daily-20261211000000', phase: 'PartiallyFailed', namespaces: ['shop', 'db'], startedAt: hour(9), completedAt: hour(9), expiresAt: null, errors: 2, warnings: 0, itemsDone: 30, itemsTotal: 31, schedule: 'pxc-daily' },
  ],
  schedules: [{ name: 'pxc-daily', cron: '0 0 * * *', namespaces: ['shop', 'db'], ttlHours: 720, paused: false, lastBackup: hour(9) }],
  restores: [], namespaces: ['db', 'shop', 'shop-restore'],
  canManage: true, canChooseStorage: true, canRestore: true, canDelete: true,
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
const show = () => renderWithProviders(<VeleroTab clusterId='c1' />)

describe('VeleroTab', () => {
  it('offers to install Velero on a storage when it is absent', async () => {
    const f = stub({ present: 'absent', ready: false, version: null, location: null, settings: null, backups: null, schedules: null, restores: null, namespaces: null, canManage: true, canChooseStorage: true, canRestore: true, canDelete: true },
      { [`PUT ${BASE}`]: { status: 202, body: { status: 'installing' } } })
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Install Velero' }))
    const dialog = await screen.findByTestId('velero-install')
    await waitFor(() => expect(within(dialog).getByRole('combobox', { name: 'Storage' }).textContent).toBe('Lab SeaweedFS'))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Install' }))
    await waitFor(() => expect(calls(f, 'PUT', BASE)).toEqual([{ targetId: 'b1' }]))
  })

  it('says a Velero installed elsewhere is left alone, and offers nothing', async () => {
    stub({ present: 'foreign', ready: true, version: 'v1.16.0', location: null, settings: null, backups: null, schedules: null, restores: null, namespaces: null, canManage: true, canRestore: true, canDelete: true })
    show()
    expect((await screen.findByTestId('velero-foreign')).textContent).toMatch(/outside ProxCenter/)
    expect(screen.queryByRole('button', { name: 'Install Velero' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Back up now' })).toBeNull()
  })

  it('follows an install under way, then says why it failed', async () => {
    stub(installed({ present: 'absent', settings: { status: 'installing', operationId: 'op-1', error: null, target, updatedAt: '' }, backups: null, schedules: null, namespaces: null }))
    show()
    expect((await screen.findByTestId('velero-installing')).textContent).toMatch(/Installing Velero/)
    cleanup()
    stub(installed({ present: 'absent', settings: { status: 'failed', operationId: 'op-1', error: 'image pull failed', target, updatedAt: '' }, backups: null, schedules: null, namespaces: null }))
    show()
    expect((await screen.findByTestId('velero-failed')).textContent).toMatch(/image pull failed/)
  })

  it('lists schedules and backups, a partial backup in warning, and the storage state', async () => {
    stub(installed({ location: { phase: 'Unavailable', message: 'AccessDenied' } }))
    show()
    expect((await screen.findByTestId('velero-location')).textContent).toMatch(/Lab SeaweedFS.*unreachable.*AccessDenied/)
    const rows = await screen.findAllByTestId('velero-backup-row')
    expect(rows).toHaveLength(2)
    expect(rows[0].textContent).toMatch(/pxc-20261211-090000.*shop.*Completed/)
    expect(rows[1].textContent).toMatch(/Partially failed.*2 errors/)
    expect((await screen.findAllByTestId('velero-schedule-row'))[0].textContent).toMatch(/pxc-daily.*shop, db.*Every day at midnight.*30 days/)
  })

  it('backs up chosen namespaces now', async () => {
    const f = stub(installed(), { [`POST ${BASE}/backups`]: { status: 201, body: { name: 'pxc-20261211-100000' } } })
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Back up now' }))
    const dialog = await screen.findByTestId('velero-backup')
    fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: 'Namespaces' }))
    fireEvent.click(await screen.findByRole('option', { name: 'shop' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Back up now' }))
    expect(await screen.findByText('Backup pxc-20261211-100000 started.')).toBeTruthy()
    expect(calls(f, 'POST', `${BASE}/backups`)).toEqual([{ namespaces: ['shop'], retentionDays: 30 }])
  })

  it('restores under a new namespace by default, warns when the target exists, once the name is typed again', async () => {
    const f = stub(installed(), { [`POST ${BASE}/restores`]: { status: 201, body: { name: 'pxc-restore-1' } } })
    show()
    const rows = await screen.findAllByTestId('velero-backup-row')
    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Restore' }))
    const dialog = await screen.findByTestId('velero-restore')
    expect((within(dialog).getByRole('textbox', { name: 'Restore shop as' }) as HTMLInputElement).value).toBe('shop-restore')
    expect(dialog.textContent).toMatch(/shop-restore exists/)
    const go = within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore' }) as HTMLButtonElement
    expect(go.disabled).toBe(true)
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Type pxc-20261211-090000 to confirm' }), { target: { value: 'pxc-20261211-090000' } })
    fireEvent.click(go)
    expect(await screen.findByText('Restore started.')).toBeTruthy()
    expect(calls(f, 'POST', `${BASE}/restores`)).toEqual([{ backup: 'pxc-20261211-090000', namespaces: ['shop'], mapping: { shop: 'shop-restore' }, confirm: 'pxc-20261211-090000' }])
  })

  it('deletes a backup after saying its data goes too', async () => {
    const f = stub(installed(), { [`DELETE ${BASE}/backups?name=pxc-20261211-090000`]: { status: 202, body: { deleting: true } } })
    show()
    fireEvent.click(within((await screen.findAllByTestId('velero-backup-row'))[0]).getByRole('button', { name: 'Delete' }))
    expect((await screen.findByTestId('velero-delete')).textContent).toMatch(/data on the storage is deleted too/)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText('Backup pxc-20261211-090000 is being deleted.')).toBeTruthy()
    expect(f.mock.calls.some(([u, i]) => u === `${BASE}/backups?name=pxc-20261211-090000` && (i as RequestInit)?.method === 'DELETE')).toBe(true)
  })

  it('offers only the lists to whoever cannot manage the cluster', async () => {
    stub(installed({ canManage: false, canRestore: false, canDelete: false }))
    show()
    expect(await screen.findAllByTestId('velero-backup-row')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'Back up now' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'New schedule' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull()
  })

  it('offers no install nor storage change to a manager of this cluster only', async () => {
    stub({ present: 'absent', ready: false, version: null, location: null, settings: null, backups: null, schedules: null, restores: null, namespaces: null, canManage: true, canChooseStorage: false, canRestore: true, canDelete: true })
    show()
    expect((await screen.findByTestId('velero-absent')).textContent).toMatch(/not installed/)
    expect(screen.queryByRole('button', { name: 'Install Velero' })).toBeNull()
  })

  it('gives a long namespace a valid default target, and keeps a backup of every namespace out of reach of the restore', async () => {
    const long = 'n'.repeat(60)
    stub(installed({
      backups: [
        { name: 'pxc-long', phase: 'Completed', namespaces: [long], startedAt: hour(1), completedAt: hour(1), expiresAt: null, errors: 0, warnings: 0, itemsDone: 1, itemsTotal: 1, schedule: null },
        { name: 'all-ns', phase: 'Completed', namespaces: [], startedAt: hour(2), completedAt: hour(2), expiresAt: null, errors: 0, warnings: 0, itemsDone: 1, itemsTotal: 1, schedule: null },
      ],
    }))
    show()
    const rows = await screen.findAllByTestId('velero-backup-row')
    expect((within(rows[1]).getByRole('button', { name: 'Restore' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Restore' }))
    const value = (within(await screen.findByTestId('velero-restore')).getByRole('textbox', { name: `Restore ${long} as` }) as HTMLInputElement).value
    expect(value.length).toBeLessThanOrEqual(63)
    expect(value).toMatch(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/)
  })

  it('sets how long a backup is kept with a slider, bounded to a year', async () => {
    const f = stub(installed(), { [`POST ${BASE}/backups`]: { status: 201, body: { name: 'pxc-20261211-100000' } } })
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Back up now' }))
    const dialog = await screen.findByTestId('velero-backup')
    fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: 'Namespaces' }))
    fireEvent.click(await screen.findByRole('option', { name: 'shop' }))
    const slider = within(dialog).getByRole('slider', { name: 'Kept (days)' }) as HTMLInputElement
    expect([slider.min, slider.max]).toEqual(['1', '365'])
    fireEvent.change(slider, { target: { value: 90 } })
    expect(within(dialog).getByTestId('velero-retention-value').textContent).toBe('90 days')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Back up now' }))
    await waitFor(() => expect(calls(f, 'POST', `${BASE}/backups`)).toEqual([{ namespaces: ['shop'], retentionDays: 90 }]))
  })

  it('shows no banner while the storage answers, only when it does not', async () => {
    stub(installed())
    show()
    await screen.findAllByTestId('velero-backup-row')
    expect(screen.queryByTestId('velero-location')).toBeNull()
  })

  it('asks for a new schedule, never a replacement of one of the same name', async () => {
    const f = stub(installed(), { [`PUT ${BASE}/schedules`]: { status: 409, body: { error: 'schedule_exists' } } })
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'New schedule' }))
    const dialog = await screen.findByTestId('velero-schedule')
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Name' }), { target: { value: 'Daily' } })
    fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: 'Namespaces' }))
    fireEvent.click(await screen.findByRole('option', { name: 'shop' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('A schedule of that name already exists.')).toBeTruthy()
    expect(calls(f, 'PUT', `${BASE}/schedules`)[0]).toMatchObject({ name: 'Daily', create: true })
  })

  it('offers to try again when the state could not be read, and says when the install was lost', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 502, json: async () => ({ error: 'cluster_unreachable' }) })))
    show()
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy()
    cleanup()
    stub(installed({ present: 'absent', settings: { status: 'failed', operationId: 'op-1', error: 'operation_lost', target, updatedAt: '' }, backups: null, schedules: null, namespaces: null }))
    show()
    expect((await screen.findByTestId('velero-failed')).textContent).toMatch(/orchestrator lost track/)
  })
})

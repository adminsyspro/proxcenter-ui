import { cleanup } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { renderWithProviders, screen, waitFor, fireEvent } from '@/__tests__/setup/renderWithProviders'
import { server, http, HttpResponse } from '@/__tests__/setup/msw-server'

import DeleteBackupDialog, {
  backupDeleteRight,
  backupDeleteUrl,
  guestBackupDeleteTarget,
  type BackupDeleteTarget,
} from './DeleteBackupDialog'

const toast = vi.hoisted(() => ({
  showToast: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}))

vi.mock('@/contexts/ToastContext', () => ({ useToast: () => toast }))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const PBS_ROW = {
  source: 'pbs',
  id: 'ds1/tenant-a/vdc-1/ct/101/1796151454',
  pbsId: 'pbs-1',
  pbsName: 'PBS',
  datastore: 'ds1',
  namespace: 'tenant-a/vdc-1',
}

const VZDUMP_ROW = {
  source: 'vzdump',
  id: 'pve1/local:backup/vzdump-lxc-101-2026_12_01-19_57_13.tar.zst',
  volid: 'local:backup/vzdump-lxc-101-2026_12_01-19_57_13.tar.zst',
  node: 'pve1',
  storage: 'local',
}

describe('guestBackupDeleteTarget', () => {
  it('targets a PBS snapshot through its PBS connection, namespace included', () => {
    expect(guestBackupDeleteTarget(PBS_ROW, 'conn-1', 'today')).toEqual({
      kind: 'pbs',
      pbsId: 'pbs-1',
      backupId: 'ds1/tenant-a/vdc-1/ct/101/1796151454',
      namespace: 'tenant-a/vdc-1',
      when: 'today',
      location: 'PBS / ds1 / tenant-a/vdc-1',
    })
  })

  it('names a root-namespace snapshot without an empty segment', () => {
    const t = guestBackupDeleteTarget({ ...PBS_ROW, namespace: '', pbsName: undefined }, 'conn-1', 'today')
    expect(t).toMatchObject({ kind: 'pbs', namespace: null, location: 'PBS / ds1' })
  })

  it('targets a vzdump archive on the node and storage that hold it', () => {
    expect(guestBackupDeleteTarget(VZDUMP_ROW, 'conn-1', 'today')).toEqual({
      kind: 'pve',
      connId: 'conn-1',
      node: 'pve1',
      storage: 'local',
      volid: 'local:backup/vzdump-lxc-101-2026_12_01-19_57_13.tar.zst',
      when: 'today',
      location: 'pve1 / local',
    })
  })

  it('has no target when a field the route needs is missing', () => {
    expect(guestBackupDeleteTarget(null, 'conn-1', 'x')).toBeNull()
    expect(guestBackupDeleteTarget(VZDUMP_ROW, undefined, 'x')).toBeNull()
    expect(guestBackupDeleteTarget({ ...VZDUMP_ROW, volid: '' }, 'conn-1', 'x')).toBeNull()
    expect(guestBackupDeleteTarget({ ...PBS_ROW, pbsId: undefined }, 'conn-1', 'x')).toBeNull()
  })
})

describe('backupDeleteUrl and backupDeleteRight', () => {
  const pbs = guestBackupDeleteTarget(PBS_ROW, 'conn-1', 'x')!
  const pve = guestBackupDeleteTarget(VZDUMP_ROW, 'conn-1', 'x')!

  it('addresses the PBS snapshot route with its namespace', () => {
    expect(backupDeleteUrl(pbs)).toBe('/api/v1/pbs/pbs-1/backups/ds1%2Ftenant-a%2Fvdc-1%2Fct%2F101%2F1796151454?ns=tenant-a%2Fvdc-1')
    expect(backupDeleteUrl({ ...pbs, namespace: null } as BackupDeleteTarget)).toBe('/api/v1/pbs/pbs-1/backups/ds1%2Ftenant-a%2Fvdc-1%2Fct%2F101%2F1796151454')
  })

  it('addresses the PVE content route with the volid as one segment', () => {
    expect(backupDeleteUrl(pve)).toBe('/api/v1/connections/conn-1/nodes/pve1/storage/local/content/local%3Abackup%2Fvzdump-lxc-101-2026_12_01-19_57_13.tar.zst')
  })

  it('asks for the right each route judges', () => {
    expect(backupDeleteRight(pbs)).toEqual(['backup.delete', 'pbs', 'pbs-1'])
    expect(backupDeleteRight(pve)).toEqual(['storage.delete', 'storage', 'conn-1:local'])
  })
})

describe('DeleteBackupDialog', () => {
  const target = guestBackupDeleteTarget(VZDUMP_ROW, 'conn-1', '12/1/2026, 7:57:13 PM')!
  const DELETE_URL = '/api/v1/connections/:c/nodes/:n/storage/:s/content/:v'

  function setup(answer: () => Response) {
    const calls: string[] = []
    server.use(http.delete(DELETE_URL, ({ request }) => {
      calls.push(new URL(request.url).pathname)
      return answer()
    }))
    const onClose = vi.fn()
    const onDeleted = vi.fn()
    renderWithProviders(<DeleteBackupDialog target={target} onClose={onClose} onDeleted={onDeleted} />)
    return { calls, onClose, onDeleted }
  }

  it('shows the date and the location, one line each', () => {
    setup(() => HttpResponse.json({ success: true }))
    expect(screen.getByText('Delete backup')).toBeInTheDocument()
    expect(screen.getByText('12/1/2026, 7:57:13 PM')).toBeInTheDocument()
    expect(screen.getByText('pve1 / local')).toBeInTheDocument()
    expect(screen.getByText(/permanently deleted/)).toBeInTheDocument()
  })

  it('deletes, confirms and hands back to the list', async () => {
    const { calls, onClose, onDeleted } = setup(() => HttpResponse.json({ success: true }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith('Backup deleted')
    expect(calls).toEqual(['/api/v1/connections/conn-1/nodes/pve1/storage/local/content/local%3Abackup%2Fvzdump-lxc-101-2026_12_01-19_57_13.tar.zst'])
  })

  it('says so when Proxmox is still running the deletion', async () => {
    const { onDeleted } = setup(() => HttpResponse.json({ success: true, pending: true, upid: 'UPID:x' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1))
    expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(/still running/))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('keeps the dialog open on the refusal and shows it', async () => {
    const { onClose, onDeleted } = setup(() => HttpResponse.json({ error: 'permission check failed' }, { status: 500 }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText('permission check failed')).toBeInTheDocument()
    expect(onDeleted).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('falls back to the HTTP status when the refusal has no body', async () => {
    setup(() => new HttpResponse(null, { status: 502 }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText('HTTP 502')).toBeInTheDocument()
  })

  it('shows a network failure', async () => {
    setup(() => HttpResponse.error())
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(document.querySelector('.MuiAlert-colorError')).not.toBeNull())
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('cancels without calling any route', () => {
    const { calls, onClose } = setup(() => HttpResponse.json({ success: true }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([])
  })

  it('renders nothing without a target', () => {
    renderWithProviders(<DeleteBackupDialog target={null} onClose={vi.fn()} onDeleted={vi.fn()} />)
    expect(screen.queryByText('Delete backup')).not.toBeInTheDocument()
  })
})

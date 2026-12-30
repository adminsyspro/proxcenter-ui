/**
 * Component tests for StorageContentBrowser.tsx: the content list is fetched
 * on mount and refetched after a delete, an upload or a download-from-URL,
 * and the upload dialog's submit dispatches on its mode.
 *
 * The chunked upload client and the task bar context are mocked: their own
 * protocol is covered elsewhere, what matters here is what the dialog hands
 * them. The storage content, delete and download-url routes are served by MSW.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, within } from '@testing-library/react'
import {
  renderWithProviders,
  screen,
  waitFor,
  fireEvent,
  userEvent,
} from '@/__tests__/setup/renderWithProviders'
import { server, http, HttpResponse } from '@/__tests__/setup/msw-server'

const h = vi.hoisted(() => ({
  uploadFileToStorage: vi.fn(),
  // Rights of the signed-in user; every test starts with all storage rights.
  permissions: new Set<string>(),
  // Provider / msp tenant (full cluster view) unless a test makes it a vDC tenant.
  fullClusterView: true,
  tasks: {
    addTask: vi.fn(),
    updateTask: vi.fn(),
    registerOnRestore: vi.fn(),
    unregisterOnRestore: vi.fn(),
    registerOnCancel: vi.fn(),
    unregisterOnCancel: vi.fn(),
  },
}))

vi.mock('@/lib/storage/uploadClient', () => ({ uploadFileToStorage: h.uploadFileToStorage }))
vi.mock('@/contexts/ProxCenterTasksContext', () => ({ useProxCenterTasks: () => h.tasks }))
vi.mock('@/components/storage/TemplateDownloadDialog', () => ({ default: () => null }))
vi.mock('@/contexts/TenantContext', () => ({ useTenant: () => ({ isFullClusterView: h.fullClusterView }) }))
vi.mock('@/contexts/RBACContext', () => ({
  useRBAC: () => ({
    hasPermission: (p: string) => h.permissions.has(p),
    // Resource-aware check (#921): the fixture grants its rights on conn-1:local only.
    hasPermissionOn: (p: string, type: string, id: string) => h.permissions.has(p) && type === 'storage' && id === 'conn-1:local',
    isAdmin: false,
    loading: false,
  }),
}))

import StorageContentBrowser from './StorageContentBrowser'

const CONN = 'conn-1'
const NODE = 'pve1'
const STORAGE = 'local'
const BASE = `*/api/v1/connections/${CONN}/nodes/${NODE}/storage/${STORAGE}`

const ISO_URL = 'https://cdimage.debian.org/debian-cd/current/amd64/iso-cd/debian-13.1.0-amd64-netinst.iso'

let contentCalls = 0
let items: Array<Record<string, unknown>> = []

function seedContent() {
  contentCalls = 0
  items = [
    { volid: 'local:iso/virtio-win-0.1.271.iso', content: 'iso', size: 700 * 1024 * 1024, ctime: 2 },
    { volid: 'local:iso/ubuntu-24.04.3-live-server-amd64.iso', content: 'iso', size: 3 * 1024 * 1024 * 1024, ctime: 1 },
  ]
  server.use(
    http.get(`${BASE}/content`, () => {
      contentCalls += 1

      return HttpResponse.json({ data: items })
    }),
  )
}

function renderBrowser(onDelete = vi.fn()) {
  renderWithProviders(
    <StorageContentBrowser connId={CONN} node={NODE} storage={STORAGE} contentTypes={['iso']} onDelete={onDelete} />,
  )

  return onDelete
}

describe('StorageContentBrowser', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.permissions = new Set(['storage.content', 'storage.upload', 'storage.delete'])
    h.fullClusterView = true
    seedContent()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('loads the storage content on mount and lists the file names, newest first', async () => {
    renderBrowser()

    await waitFor(() => expect(screen.getByText('virtio-win-0.1.271.iso')).toBeInTheDocument())
    expect(contentCalls).toBe(1)
    expect(screen.getByText('ISO Images (2)')).toBeInTheDocument()

    const names = screen.getAllByText(/\.iso$/).map(el => el.textContent)

    expect(names).toEqual(['virtio-win-0.1.271.iso', 'ubuntu-24.04.3-live-server-amd64.iso'])
  })

  it('deletes the volume, then reloads the content and notifies the parent', async () => {
    let deleted = ''

    server.use(
      http.delete(`${BASE}/content/:volid`, ({ params }) => {
        deleted = String(params.volid)
        items = items.filter(i => i.volid !== deleted)

        return HttpResponse.json({ data: null })
      }),
    )
    const onDelete = renderBrowser()

    await waitFor(() => expect(screen.getByText('virtio-win-0.1.271.iso')).toBeInTheDocument())
    fireEvent.click(screen.getAllByTitle('Delete')[0])

    const dialog = await screen.findByRole('dialog')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1))
    expect(deleted).toBe('local:iso/virtio-win-0.1.271.iso')
    await waitFor(() => expect(screen.queryByText('virtio-win-0.1.271.iso')).toBeNull())
    expect(contentCalls).toBe(2)
    expect(screen.getByText('ISO Images (1)')).toBeInTheDocument()
  })

  it('submits a picked file through the chunked upload client', async () => {
    h.uploadFileToStorage.mockReturnValue(new Promise(() => {}))
    renderBrowser()

    await waitFor(() => expect(screen.getByText('virtio-win-0.1.271.iso')).toBeInTheDocument())
    fireEvent.click(screen.getByTitle('Upload'))

    const dialog = await screen.findByRole('dialog')
    const file = new File(['iso-bytes'], 'alpine-virt-3.22.1-x86_64.iso', { type: 'application/octet-stream' })

    fireEvent.change(dialog.querySelector('input[type="file"]')!, { target: { files: [file] } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Upload' }))

    await waitFor(() => expect(h.uploadFileToStorage).toHaveBeenCalledTimes(1))
    expect(h.uploadFileToStorage.mock.calls[0][0]).toMatchObject({
      connId: CONN,
      node: NODE,
      storage: STORAGE,
      file,
      contentType: 'iso',
    })
    expect(h.tasks.addTask).toHaveBeenCalledWith(expect.objectContaining({
      type: 'upload',
      label: 'Upload alpine-virt-3.22.1-x86_64.iso',
      cancelUrl: `/api/v1/connections/${CONN}/nodes/${NODE}/storage/${STORAGE}/upload`,
    }))
  })

  it('preselects the type of the section the upload was opened from, not the first uploadable one', async () => {
    h.uploadFileToStorage.mockReturnValue(new Promise(() => {}))
    // `import` comes first and is uploadable too; the ISO section opens the dialog.
    renderWithProviders(
      <StorageContentBrowser connId={CONN} node={NODE} storage={STORAGE} contentTypes={['import', 'iso']} onDelete={vi.fn()} />,
    )

    await waitFor(() => expect(screen.getByText('virtio-win-0.1.271.iso')).toBeInTheDocument())
    fireEvent.click(screen.getByTitle('Upload'))

    const dialog = await screen.findByRole('dialog')
    const file = new File(['iso-bytes'], 'alpine.iso', { type: 'application/octet-stream' })

    fireEvent.change(dialog.querySelector('input[type="file"]')!, { target: { files: [file] } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Upload' }))

    await waitFor(() => expect(h.uploadFileToStorage).toHaveBeenCalledTimes(1))
    expect(h.uploadFileToStorage.mock.calls[0][0]).toMatchObject({ contentType: 'iso' })
  })

  it('downloads from a URL with the file name taken from its path, then reloads the content', async () => {
    let body: Record<string, unknown> | null = null

    server.use(
      http.post(`${BASE}/download-url`, async ({ request }) => {
        body = await request.json() as Record<string, unknown>

        return HttpResponse.json({ data: 'UPID:pve1:0001:download' })
      }),
    )
    const onDelete = renderBrowser()

    await waitFor(() => expect(screen.getByText('virtio-win-0.1.271.iso')).toBeInTheDocument())
    fireEvent.click(screen.getByTitle('Upload'))

    const dialog = await screen.findByRole('dialog')

    fireEvent.click(within(dialog).getByRole('button', { name: /Download from URL/ }))
    fireEvent.change(within(dialog).getByLabelText('URL'), { target: { value: ISO_URL } })

    await waitFor(() => expect(within(dialog).getByLabelText('Filename')).toHaveValue('debian-13.1.0-amd64-netinst.iso'))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Download' }))

    await waitFor(() => expect(body).not.toBeNull())
    // The certificate of the server is verified unless the operator unticks it.
    expect(body).toEqual({ url: ISO_URL, content: 'iso', filename: 'debian-13.1.0-amd64-netinst.iso', verifyCertificates: true })

    // The dialog closes and the list is refreshed 1.5 s after the task is accepted.
    await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1), { timeout: 3000 })
    expect(contentCalls).toBe(2)
  })

  it('sends verifyCertificates false only when the operator unticks the box, offered for an HTTPS URL alone', async () => {
    let body: Record<string, unknown> | null = null

    server.use(
      http.post(`${BASE}/download-url`, async ({ request }) => {
        body = await request.json() as Record<string, unknown>

        return HttpResponse.json({ data: 'UPID:pve1:0001:download' })
      }),
    )
    renderBrowser()

    await waitFor(() => expect(screen.getByText('virtio-win-0.1.271.iso')).toBeInTheDocument())
    fireEvent.click(screen.getByTitle('Upload'))

    const dialog = await screen.findByRole('dialog')

    fireEvent.click(within(dialog).getByRole('button', { name: /Download from URL/ }))
    fireEvent.change(within(dialog).getByLabelText('URL'), { target: { value: 'http://mirror.lan/x.iso' } })
    expect(within(dialog).queryByLabelText('Verify the server certificate')).not.toBeInTheDocument()

    fireEvent.change(within(dialog).getByLabelText('URL'), { target: { value: ISO_URL } })
    const box = await within(dialog).findByLabelText('Verify the server certificate')

    expect(box).toBeChecked()
    await userEvent.click(box)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Download' }))

    await waitFor(() => expect(body).not.toBeNull())
    expect(body).toMatchObject({ url: ISO_URL, verifyCertificates: false })
  })

  it('a vDC tenant uploads a file but is never offered the download from a URL (the route refuses it)', async () => {
    h.fullClusterView = false
    renderBrowser()

    await waitFor(() => expect(screen.getByText('virtio-win-0.1.271.iso')).toBeInTheDocument())
    fireEvent.click(screen.getByTitle('Upload'))

    const dialog = await screen.findByRole('dialog')

    expect(within(dialog).queryByRole('button', { name: /Download from URL/ })).toBeNull()
    expect(within(dialog).queryByLabelText('URL')).toBeNull()
    expect(within(dialog).getByText('Click to select a file')).toBeInTheDocument()
  })

  // Issue #920: each write control follows the right its route enforces.
  it('hides the delete buttons without storage.delete', async () => {
    h.permissions.delete('storage.delete')
    renderBrowser()

    await waitFor(() => expect(screen.getByText('virtio-win-0.1.271.iso')).toBeInTheDocument())
    expect(screen.queryAllByTitle('Delete')).toHaveLength(0)
    expect(screen.getByTitle('Upload')).toBeInTheDocument()
  })

  it('hides the upload button without storage.upload', async () => {
    h.permissions.delete('storage.upload')
    renderBrowser()

    await waitFor(() => expect(screen.getByText('virtio-win-0.1.271.iso')).toBeInTheDocument())
    expect(screen.queryByTitle('Upload')).toBeNull()
    expect(screen.getAllByTitle('Delete').length).toBeGreaterThan(0)
  })

  it('readOnly still hides every write control, whatever the rights', async () => {
    renderWithProviders(
      <StorageContentBrowser connId={CONN} node={NODE} storage={STORAGE} contentTypes={['iso']} readOnly />,
    )

    await waitFor(() => expect(screen.getByText('virtio-win-0.1.271.iso')).toBeInTheDocument())
    expect(screen.queryByTitle('Upload')).toBeNull()
    expect(screen.queryAllByTitle('Delete')).toHaveLength(0)
  })
})

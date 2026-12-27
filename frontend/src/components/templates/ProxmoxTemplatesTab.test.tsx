import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, within } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import type { CloneVmDialog, CloneVmParams } from '@/components/hardware/CloneVmDialog'

type DialogProps = Parameters<typeof CloneVmDialog>[0]

const state = vi.hoisted(() => ({
  isVdcTenant: false,
  canClone: true,
  trackTask: vi.fn(),
  dialog: null as unknown,
}))

vi.mock('@/hooks/useIsVdcTenant', () => ({ useIsVdcTenant: () => state.isVdcTenant }))
vi.mock('@/hooks/useTaskTracker', () => ({ useTaskTracker: () => ({ trackTask: state.trackTask }) }))
vi.mock('@/contexts/RBACContext', () => ({
  useRBAC: () => ({ hasPermission: (p: string) => p === 'vm.clone' && state.canClone }),
}))
vi.mock('@/components/hardware/CloneVmDialog', () => ({
  CloneVmDialog: (props: unknown) => {
    state.dialog = props
    return <div data-testid="clone-dialog" />
  },
}))

import ProxmoxTemplatesTab from './ProxmoxTemplatesTab'

const UPID = 'UPID:pve1:0001:0002:0003:qmclone:9940:root@pam:'
const GiB = 1024 ** 3

const row = (over: Record<string, unknown>) => ({
  connId: 'c1', connectionName: 'PROD', scope: 'cluster', type: 'qemu', node: 'pve1', vmid: '9940', name: 'win2025-tpl',
  template: true, diskGb: 64, diskTotal: 64 * GiB, ostype: 'win11', bios: 'ovmf', ...over,
  id: `${over.connId ?? 'c1'}:${over.type ?? 'qemu'}:${over.node ?? 'pve1'}:${over.vmid ?? '9940'}`,
})

const rows = [
  row({}),
  row({ connId: 'c2', connectionName: 'DR', scope: 'standalone', node: 'pve9', name: 'win-dr-tpl' }),
  row({ type: 'lxc', vmid: '9001', name: 'debian13-ct', ostype: 'debian', bios: null, diskGb: 8, diskTotal: 8 * GiB }),
  row({ vmid: '9002', node: 'pve3', name: 'offline-tpl', ostype: null, bios: null, diskTotal: undefined }),
]

let calls: Array<[string, RequestInit | undefined]> = []

function stubFetch(list: unknown, status = 200) {
  calls = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push([url, init])
    const body = init?.method === 'POST' ? { data: UPID } : list
    return new Response(JSON.stringify(body), { status })
  }))
}

const rowOf = (name: string) => screen.getByText(name).closest('[role="row"]') as HTMLElement
const dialogProps = () => state.dialog as DialogProps
const params: CloneVmParams = { targetNode: 'pve1', newVmid: 150, name: 'web', full: true }

async function renderTab(list: unknown = { data: { vms: rows, partial: false } }, status = 200) {
  stubFetch(list, status)
  renderWithProviders(<ProxmoxTemplatesTab />)
}

beforeEach(() => {
  Object.assign(state, { isVdcTenant: false, canClone: true, dialog: null })
  state.trackTask.mockReset()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ProxmoxTemplatesTab (roadmap#182)', () => {
  it('asks for the templates alone and shows OS, firmware, disk and place', async () => {
    await renderTab()
    await waitFor(() => expect(screen.getByText('win2025-tpl')).toBeInTheDocument())

    expect(calls[0][0]).toBe('/api/v1/vms?templates=1')
    const windows = within(rowOf('win2025-tpl'))
    for (const text of ['9940', 'Windows 11/2022/2025', 'OVMF (UEFI)', 'pve1', 'PROD']) {
      expect(windows.getByText(text)).toBeInTheDocument()
    }
    expect(windows.getByText(/^64(\.0+)? G/)).toBeInTheDocument()
    expect(within(rowOf('debian13-ct')).getByText('debian')).toBeInTheDocument()
  })

  it('marks a host with the Proxmox logo, and a connection as a cluster or a single host', async () => {
    await renderTab()
    await waitFor(() => expect(screen.getByText('win2025-tpl')).toBeInTheDocument())

    const cell = (name: string, field: string) => rowOf(name).querySelector(`[data-field="${field}"]`) as HTMLElement
    const logo = 'img[src*="proxmox-logo"]'

    expect(cell('win2025-tpl', 'node').querySelector(logo)).not.toBeNull()
    expect(cell('win2025-tpl', 'connectionName').querySelector('.ri-server-fill')).not.toBeNull()
    expect(cell('win-dr-tpl', 'connectionName').querySelector('.ri-server-fill')).toBeNull()
    expect(cell('win-dr-tpl', 'connectionName').querySelector(logo)).not.toBeNull()
  })

  it('does not invent an OS or a firmware when the config could not be read', async () => {
    await renderTab()
    await waitFor(() => expect(screen.getByText('offline-tpl')).toBeInTheDocument())

    const offline = within(rowOf('offline-tpl'))
    expect(offline.getAllByText('-')).toHaveLength(2)
    expect(offline.queryByText('SeaBIOS')).toBeNull()
  })

  it('keeps out a guest that is not a template', async () => {
    await renderTab({ data: { vms: [...rows, row({ vmid: '100', name: 'web-1', template: false })] } })
    await waitFor(() => expect(screen.getByText('win2025-tpl')).toBeInTheDocument())
    expect(screen.queryByText('web-1')).toBeNull()
  })

  it('filters by text and by connection', async () => {
    await renderTab()
    await waitFor(() => expect(screen.getByText('win2025-tpl')).toBeInTheDocument())

    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Connection' }))
    fireEvent.click(await screen.findByRole('option', { name: 'DR' }))
    await waitFor(() => expect(screen.queryByText('win2025-tpl')).toBeNull())
    expect(screen.getByText('win-dr-tpl')).toBeInTheDocument()

    fireEvent.change(screen.getByRole('textbox', { name: 'Search a template' }), { target: { value: 'debian' } })
    await waitFor(() => expect(screen.getByText('No template matches these filters.')).toBeInTheDocument())
  })

  it('clones the template of the row, even with the same id on another connection, and follows the task', async () => {
    await renderTab()
    await waitFor(() => expect(screen.getByText('win-dr-tpl')).toBeInTheDocument())

    fireEvent.click(within(rowOf('win-dr-tpl')).getByRole('button', { name: 'Deploy' }))
    expect(dialogProps()).toMatchObject({ connId: 'c2', currentNode: 'pve9', vmid: '9940', vmType: 'qemu', existingVmids: [9940] })

    await dialogProps().onClone(params)

    expect(calls.at(-1)?.[0]).toBe('/api/v1/connections/c2/guests/qemu/pve9/9940/clone')
    expect(state.trackTask).toHaveBeenCalledWith(expect.objectContaining({ upid: UPID, connId: 'c2', node: 'pve9' }))

    dialogProps().onClose()
    await waitFor(() => expect(screen.queryByTestId('clone-dialog')).toBeNull())
  })

  it('offers no deployment without vm.clone', async () => {
    state.canClone = false
    await renderTab()
    await waitFor(() => expect(screen.getByText('win2025-tpl')).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: 'Deploy' })).toBeNull()
  })

  it('names no host nor connection to a vDC tenant', async () => {
    state.isVdcTenant = true
    await renderTab()
    await waitFor(() => expect(screen.getByText('win2025-tpl')).toBeInTheDocument())
    for (const hidden of ['pve1', 'pve9', 'PROD', 'DR', 'Node', 'Connection']) expect(screen.queryByText(hidden)).toBeNull()
    expect(screen.queryByRole('combobox', { name: 'Connection' })).toBeNull()
  })

  it('says when there is no template, and when the list may be incomplete', async () => {
    await renderTab({ data: { vms: [], partial: true } })
    await waitFor(() => expect(screen.getByText('No Proxmox template')).toBeInTheDocument())
    expect(screen.getByRole('img', { name: /may be incomplete/ })).toBeInTheDocument()
  })

  it('shows why the list could not be read, never an empty list', async () => {
    await renderTab({ error: 'Forbidden' }, 403)
    await waitFor(() => expect(screen.getByText('Cannot load the templates: Forbidden')).toBeInTheDocument())
    expect(screen.queryByText('No Proxmox template')).toBeNull()
  })
})

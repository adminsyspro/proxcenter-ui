import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { renderWithProviders } from '@/__tests__/setup/renderWithProviders'

import TreeDialogs, { type TreeDialogsProps } from './TreeDialogs'

vi.mock('@/contexts/RBACContext', () => ({ useRBAC: () => ({ hasPermission: () => true }) }))
vi.mock('@/contexts/TenantContext', () => ({ useTenant: () => ({ loading: false, isFullClusterView: true }) }))
vi.mock('@/hooks/useTaskTracker', () => ({ useTaskTracker: () => ({ trackTask: vi.fn() }) }))
vi.mock('@/contexts/ToastContext', () => ({ useToast: () => ({}) }))
vi.mock('@/hooks/useCephNoout', () => ({ useCephNoout: () => ({}) }))

const guest = { mouseX: 10, mouseY: 10, connId: 'c1', node: 'pve1', type: 'qemu', vmid: '101', name: 'web', status: 'stopped', isCluster: true, sshEnabled: true }
const closed = { open: false, connId: '', node: '' }

describe('TreeDialogs - guest menu', () => {
  it.each([
    { entry: 'Clone', target: 'setCloneTarget', open: 'setCloneDialogOpen' },
    { entry: 'Convert to Template', target: 'setTemplateTarget', open: 'setTemplateDialogOpen' },
    { entry: 'Migrate', target: 'setMigrateTarget', open: 'setMigrateDialogOpen' },
  ] as const)('opens the dialog of "$entry" on the guest and closes the menu', ({ entry, target, open }) => {
    const calls = { [target]: vi.fn(), [open]: vi.fn(), handleCloseContextMenu: vi.fn() }
    const props = {
      contextMenu: guest,
      snackbar: { open: false, message: '', severity: 'info' },
      unlockErrorDialog: { open: false, error: '' },
      shellDialog: { ...closed, loading: false, data: null, error: null },
      bulkActionDialog: { ...closed, action: null, targetNode: '' },
      vmActionConfirm: null, vmActionError: null, cloneTarget: null, templateTarget: null, migrateTarget: null,
      snapshotTarget: null, backupTarget: null, tagDialog: null, clusterContextMenu: null, nodeContextMenu: null,
      maintenanceTarget: null, maintenanceError: null,
      cloneDialogOpen: false, templateDialogOpen: false, migrateDialogOpen: false, snapshotDialogOpen: false, backupDialogOpen: false,
      snapshotName: '', snapshotDesc: '', backupStorage: '', backupMode: 'snapshot', backupCompress: 'zstd',
      allVms: [], clusters: [], backupStorages: [], tagDialogTags: [],
      getNodeVms: () => [], getOtherNodes: () => [],
      ...calls,
    } as unknown as TreeDialogsProps

    renderWithProviders(<TreeDialogs {...props} />)
    fireEvent.click(screen.getByRole('menuitem', { name: entry }))

    expect(calls[target]).toHaveBeenCalledWith(guest)
    expect(calls[open]).toHaveBeenCalledWith(true)
    expect(calls.handleCloseContextMenu).toHaveBeenCalledOnce()
  })
})

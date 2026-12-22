'use client'

import { Divider, ListItemIcon, ListItemText, Menu, MenuItem } from '@mui/material'
import { useTranslations } from 'next-intl'

import { type GuestAction, useGuestActionRights } from '@/hooks/useGuestActionRights'

import { ContextMenuHeader, contextMenuPaperSx, MenuIcon } from './contextMenuParts'
import { StatusIcon } from './TreeIcons'

export type GuestMenuTarget = {
  mouseX: number
  mouseY: number
  connId: string
  node: string
  type: string
  vmid: string
  name: string
  status?: string
  isCluster: boolean
  template?: boolean
  sshEnabled?: boolean
}

type Entry = {
  key: string
  icon: string
  tone?: string
  label: string
  right: GuestAction
  onClick: () => void
  /** Greyed by the state of the guest, whatever the rights. */
  off?: boolean
}

/** The right-click menu of a guest of the tree. An action the user has no right to run is greyed. */
export default function GuestContextMenu({ target, busy, unlocking, migratable, onClose, onPower, onClone, onTemplate, onSnapshot, onBackup, onMigrate, onConsole, onUnlock }: Readonly<{
  target: GuestMenuTarget | null
  busy: boolean
  unlocking: boolean
  /** Whether this tenant places its guests itself. */
  migratable: boolean
  onClose: () => void
  onPower: (action: string) => void
  onClone: () => void
  onTemplate: () => void
  onSnapshot: () => void
  onBackup: () => void
  onMigrate: () => void
  onConsole: () => void
  onUnlock: () => void
}>) {
  const t = useTranslations()
  const can = useGuestActionRights()
  const running = target?.status === 'running'
  const paused = target?.status === 'paused'
  const clone: Entry = { key: 'clone', icon: 'ri-file-copy-line', label: t('audit.actions.clone'), right: 'clone', onClick: onClone }

  // One list per block of the menu; a divider goes between them.
  const blocks: Entry[][] = target?.template ? [[{ ...clone, tone: 'primary.main' }]] : [
    [
      { key: 'start', icon: 'ri-play-fill', tone: 'success.main', label: paused ? t('vmActions.resume') : t('audit.actions.start'), right: paused ? 'resume' : 'start', off: running, onClick: () => onPower('start') },
      { key: 'pause', icon: 'ri-pause-fill', tone: 'info.main', label: t('inventory.pause'), right: 'suspend', off: !running, onClick: () => onPower('suspend') },
      { key: 'hibernate', icon: 'ri-zzz-line', tone: 'info.main', label: t('inventory.hibernate'), right: 'suspend', off: !running, onClick: () => onPower('hibernate') },
      { key: 'shutdown', icon: 'ri-shut-down-line', tone: 'warning.main', label: t('inventoryPage.shutdownClean'), right: 'shutdown', off: !running, onClick: () => onPower('shutdown') },
      { key: 'stop', icon: 'ri-stop-fill', tone: 'error.main', label: t('audit.actions.stop'), right: 'stop', off: !running, onClick: () => onPower('stop') },
      { key: 'reboot', icon: 'ri-restart-line', tone: 'warning.main', label: t('inventory.reboot'), right: 'reboot', off: !running, onClick: () => onPower('reboot') },
      { key: 'reset', icon: 'ri-loop-left-line', tone: 'error.main', label: t('inventory.reset'), right: 'reboot', off: !running, onClick: () => onPower('reset') },
    ],
    [
      clone,
      { key: 'template', icon: 'ri-file-copy-fill', label: t('templates.convertToTemplate'), right: 'template', off: running, onClick: onTemplate },
    ],
    [
      { key: 'snapshot', icon: 'ri-camera-line', label: t('inventory.takeSnapshot'), right: 'snapshot', onClick: onSnapshot },
      { key: 'backup', icon: 'ri-save-line', label: t('inventory.backupNow'), right: 'backup', onClick: onBackup },
    ],
    [
      ...(target?.isCluster && migratable ? [{ key: 'migrate', icon: 'ri-exchange-line', label: t('audit.actions.migrate'), right: 'migrate', onClick: onMigrate } satisfies Entry] : []),
      { key: 'console', icon: 'ri-terminal-box-line', label: t('inventory.console'), right: 'console', onClick: onConsole },
      ...(target?.sshEnabled ? [{ key: 'unlock', icon: 'ri-lock-unlock-line', tone: 'warning.main', label: t('inventory.unlock'), right: 'unlock', off: unlocking, onClick: onUnlock } satisfies Entry] : []),
    ],
  ]

  return (
    <Menu
      open={target !== null}
      onClose={onClose}
      anchorReference="anchorPosition"
      anchorPosition={target ? { top: target.mouseY, left: target.mouseX } : undefined}
      slotProps={{ paper: { sx: contextMenuPaperSx } }}
    >
      {/* The VMID on the right: the identifier the tree carries. */}
      <ContextMenuHeader
        // Same status-dotted icon as the tree row the menu was opened from.
        icon={target ? <StatusIcon type="vm" vmType={target.type} template={target.template} status={target.status} size={16} /> : null}
        label={target?.name}
        hint={target?.vmid}
      />
      {blocks.flatMap((entries, index) => [
        index > 0 ? <Divider key={`divider-${entries[0].key}`} /> : null,
        ...entries.map(entry => (
          <MenuItem key={entry.key} onClick={entry.onClick} disabled={busy || entry.off || !can(entry.right)}>
            <ListItemIcon><MenuIcon name={entry.icon} tone={entry.tone} /></ListItemIcon>
            <ListItemText>{entry.label}</ListItemText>
          </MenuItem>
        )),
      ])}
    </Menu>
  )
}

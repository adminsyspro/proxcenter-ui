'use client'

import React from 'react'
import { useGuestActionRights } from '@/hooks/useGuestActionRights'
import { paletteColor } from '@/utils/paletteColor'
import { useTranslations } from 'next-intl'

import {
  Divider,
  IconButton,
  Stack,
  Tooltip as MuiTooltip,
} from '@mui/material'

const PlayArrowIcon = (props: any) => <i className="ri-play-fill" style={{ fontSize: props?.fontSize === 'small' ? 18 : 20, color: paletteColor(props?.sx?.color), ...props?.style }} />
const StopIcon = (props: any) => <i className="ri-stop-fill" style={{ fontSize: props?.fontSize === 'small' ? 18 : 20, color: paletteColor(props?.sx?.color), ...props?.style }} />
const PauseIcon = (props: any) => <i className="ri-pause-fill" style={{ fontSize: props?.fontSize === 'small' ? 18 : 20, color: paletteColor(props?.sx?.color), ...props?.style }} />
const PowerSettingsNewIcon = (props: any) => <i className="ri-shut-down-line" style={{ fontSize: props?.fontSize === 'small' ? 18 : 20, color: paletteColor(props?.sx?.color), ...props?.style }} />
const MoveUpIcon = (props: any) => <i className="ri-upload-2-line" style={{ fontSize: props?.fontSize === 'small' ? 18 : 20, color: paletteColor(props?.sx?.color), ...props?.style }} />
const ContentCopyIcon = (props: any) => <i className="ri-file-copy-line" style={{ fontSize: props?.fontSize === 'small' ? 18 : 20, color: paletteColor(props?.sx?.color), ...props?.style }} />
const DescriptionIcon = (props: any) => <i className="ri-file-text-line" style={{ fontSize: props?.fontSize === 'small' ? 18 : 20, color: paletteColor(props?.sx?.color), ...props?.style }} />

function VmActions({
  disabled,
  vmStatus,
  isCluster,
  isLocked,
  lockType,
  canMigrate = true,
  canMoveVdc = false,
  onStart,
  onShutdown,
  onStop,
  onPause,
  onMigrate,
  onMoveVdc,
  onClone,
  onConvertTemplate,
  onDelete,
  onUnlock,
}: {
  disabled?: boolean
  vmStatus?: string
  isCluster?: boolean
  isLocked?: boolean
  lockType?: string
  // Tenant admins don't manage placement — the provider does. Hide the
  // migrate icon entirely (and its divider when nothing else needs it)
  // rather than disabling, since there's no useful "informational" value
  // in a non-clickable migrate button.
  canMigrate?: boolean
  // #1335: move the VM to another vDC of its tenant (vm.move_vdc, a tenant
  // with at least two vDCs, or the provider on a guest of a vDC).
  canMoveVdc?: boolean
  onStart: () => void
  onShutdown: () => void
  onStop: () => void
  onPause: () => void
  onMigrate: () => void
  onMoveVdc?: () => void
  onClone: () => void
  onConvertTemplate: () => void
  onDelete: () => void
  onUnlock?: () => void
}) {
  const t = useTranslations()
  const can = useGuestActionRights()
  const isRunning = vmStatus === 'running'

  return (
    <Stack direction="row" spacing={0.25} sx={{ alignItems: 'center', ml: 'auto' }}>
      {/* Start (resume when the guest is paused) */}
      <MuiTooltip title={vmStatus === 'paused' ? t('vmActions.resume') : t('audit.actions.start')}>
        <span>
          <IconButton
            size="small"
            onClick={onStart}
            disabled={disabled || isRunning || !can(vmStatus === 'paused' ? 'resume' : 'start')}
            sx={{ color: '#2e7d32', '&:hover': { bgcolor: 'rgba(46,125,50,0.12)' } }}
          >
            <PlayArrowIcon fontSize="small" />
          </IconButton>
        </span>
      </MuiTooltip>

      {/* Shutdown */}
      <MuiTooltip title={t('inventoryPage.shutdownClean')}>
        <span>
          <IconButton
            size="small"
            onClick={onShutdown}
            disabled={disabled || !isRunning || !can('shutdown')}
            sx={{ color: '#f59e0b', '&:hover': { bgcolor: 'rgba(245,158,11,0.12)' } }}
          >
            <PowerSettingsNewIcon fontSize="small" />
          </IconButton>
        </span>
      </MuiTooltip>

      {/* Stop */}
      <MuiTooltip title={t('audit.actions.stop')}>
        <span>
          <IconButton
            size="small"
            onClick={onStop}
            disabled={disabled || !isRunning || !can('stop')}
            sx={{ color: '#c62828', '&:hover': { bgcolor: 'rgba(198,40,40,0.12)' } }}
          >
            <StopIcon fontSize="small" />
          </IconButton>
        </span>
      </MuiTooltip>

      {/* Pause */}
      <MuiTooltip title={t('audit.actions.suspend')}>
        <span>
          <IconButton
            size="small"
            onClick={onPause}
            disabled={disabled || !isRunning || !can('suspend')}
            sx={{ color: '#1976d2', '&:hover': { bgcolor: 'rgba(25,118,210,0.12)' } }}
          >
            <PauseIcon fontSize="small" />
          </IconButton>
        </span>
      </MuiTooltip>

      <Divider orientation="vertical" flexItem sx={{ mx: 0.5 }} />

      {/* Migrate - toujours visible (cross-cluster disponible même pour standalone) */}
      {canMigrate && (
        <MuiTooltip title={t('audit.actions.migrate')}>
          <span>
            <IconButton
              size="small"
              onClick={onMigrate}
              disabled={disabled || !can('migrate')}
              sx={{ color: 'text.secondary', '&:hover': { bgcolor: 'action.hover' } }}
            >
              <MoveUpIcon fontSize="small" />
            </IconButton>
          </span>
        </MuiTooltip>
      )}

      {canMoveVdc && onMoveVdc && (
        <MuiTooltip title={t('moveVdc.action')}>
          <span>
            <IconButton
              size="small"
              onClick={onMoveVdc}
              disabled={disabled}
              aria-label={t('moveVdc.action')}
              sx={{ color: 'text.secondary', '&:hover': { bgcolor: 'action.hover' } }}
            >
              <i className="ri-arrow-left-right-line" style={{ fontSize: 18 }} />
            </IconButton>
          </span>
        </MuiTooltip>
      )}

      {/* Clone */}
      <MuiTooltip title={t('audit.actions.clone')}>
        <span>
          <IconButton
            size="small"
            onClick={onClone}
            disabled={disabled || !can('clone')}
            sx={{ color: 'text.secondary', '&:hover': { bgcolor: 'action.hover' } }}
          >
            <ContentCopyIcon fontSize="small" />
          </IconButton>
        </span>
      </MuiTooltip>

      {/* Convert to Template */}
      <MuiTooltip title={t('templates.convertToTemplate')}>
        <span>
          <IconButton
            size="small"
            onClick={onConvertTemplate}
            disabled={disabled || isRunning || !can('template')}
            sx={{ color: 'text.secondary', '&:hover': { bgcolor: 'action.hover' } }}
          >
            <DescriptionIcon fontSize="small" />
          </IconButton>
        </span>
      </MuiTooltip>

      <Divider orientation="vertical" flexItem sx={{ mx: 0.5 }} />

      {/* Delete VM */}
      <MuiTooltip title={isRunning ? t('inventory.vmRunningWarning') : t('inventory.deleteVm')}>
        <span>
          <IconButton
            size="small"
            onClick={onDelete}
            disabled={disabled || isRunning || !can('delete')}
            sx={{ 
              color: isRunning ? 'text.disabled' : 'error.main', 
              '&:hover': { bgcolor: 'rgba(244,67,54,0.12)' } 
            }}
          >
            <i className="ri-delete-bin-line" style={{ fontSize: 18 }} />
          </IconButton>
        </span>
      </MuiTooltip>

      {/* Unlock - Only shown when VM is locked */}
      {isLocked && onUnlock && (
        <>
          <Divider orientation="vertical" flexItem sx={{ mx: 0.5 }} />
          <MuiTooltip title={`${t('inventory.unlock')} (${lockType || 'locked'})`}>
            <span>
              <IconButton
                size="small"
                onClick={onUnlock}
                disabled={disabled || !can('unlock')}
                sx={{ 
                  color: '#f59e0b',
                  '&:hover': { bgcolor: 'rgba(245,158,11,0.12)' } 
                }}
              >
                <i className="ri-lock-unlock-line" style={{ fontSize: 18 }} />
              </IconButton>
            </span>
          </MuiTooltip>
        </>
      )}
    </Stack>
  )
}

/** The same place for a template: it can only be cloned or deleted. */
export function TemplateActions({ onClone, onDelete }: Readonly<{ onClone: () => void; onDelete: () => void }>) {
  const t = useTranslations()
  const can = useGuestActionRights()

  return (
    <>
      <MuiTooltip title={t('hardware.clone')}>
        <span>
          <IconButton size="small" onClick={onClone} disabled={!can('clone')} sx={{ bgcolor: 'action.hover', '&:hover': { bgcolor: 'action.selected' } }}>
            <i className="ri-file-copy-line" style={{ fontSize: 18 }} />
          </IconButton>
        </span>
      </MuiTooltip>
      <MuiTooltip title={t('common.delete')}>
        <span>
          <IconButton size="small" onClick={onDelete} disabled={!can('delete')} color="error" sx={{ bgcolor: 'action.hover', '&:hover': { bgcolor: 'error.main', color: 'white' } }}>
            <i className="ri-delete-bin-line" style={{ fontSize: 18 }} />
          </IconButton>
        </span>
      </MuiTooltip>
    </>
  )
}

export default VmActions

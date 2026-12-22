'use client'

import { useMemo, useState } from 'react'

import { Box, Slider, Stack, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import GuestBatchDialog, { type GuestBatchTarget } from '@/components/GuestBatchDialog'
import {
  BULK_POWER_PER_NODE_MAX, BULK_POWER_PER_NODE_MIN, readPerNodePreference,
  runBulkGuestPower, writePerNodePreference, type BulkGuestStatus, type BulkPowerAction,
} from '@/lib/inventory/bulkGuestPower'

// Power action on a hand-picked set of guests (roadmap#197): the operator
// confirms and sets how many tasks each host runs at once, then follows every
// guest until its Proxmox task ends.

export type BulkPowerTarget = GuestBatchTarget

/** Icon and palette colour of each action, shared with the power menu. */
export const POWER_ACTION_LOOK: Record<BulkPowerAction, { icon: string; color: 'success' | 'warning' | 'info' | 'error' }> = {
  start: { icon: 'ri-play-fill', color: 'success' },
  shutdown: { icon: 'ri-shut-down-line', color: 'warning' },
  reboot: { icon: 'ri-restart-line', color: 'info' },
  stop: { icon: 'ri-stop-fill', color: 'error' },
}

/** The status a guest shows: the one its finished task gave it, else the one it had when picked. */
export function shownStatus(action: BulkPowerAction, row: { status: BulkGuestStatus }, before?: string): string | undefined {
  if (row.status !== 'completed') return before

  return action === 'start' || action === 'reboot' ? 'running' : 'stopped'
}

export default function BulkPowerDialog({ action, guests, skipped, onClose }: {
  action: BulkPowerAction
  /** The guests the action applies to (start: the stopped ones, otherwise the running ones). */
  guests: BulkPowerTarget[]
  /** Selected guests left out because the action does not apply to them. */
  skipped: number
  onClose: () => void
}) {
  const t = useTranslations()
  const [perNode, setPerNode] = useState(readPerNodePreference)
  const hosts = useMemo(() => new Set(guests.map(g => `${g.connId}\u0000${g.node}`)).size, [guests])

  return (
    <GuestBatchDialog
      testId="bulk-power"
      guests={guests}
      look={POWER_ACTION_LOOK[action]}
      title={t(`bulkPower.title.${action}`, { count: guests.length })}
      description={t(`bulkPower.running.${action}`)}
      confirmLabel={t('common.confirm')}
      run={options => {
        writePerNodePreference(perNode)

        return runBulkGuestPower(guests, action, { perNode, ...options })
      }}
      powerState={(guest, row) => shownStatus(action, row, guest.status)}
      onClose={onClose}
    >
      <Stack spacing={2}>
        <Typography variant="body2">{t('bulkPower.scope', { count: guests.length, hosts })}</Typography>
        {skipped > 0 && (
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t(`bulkPower.skipped.${action === 'start' ? 'start' : 'other'}`, { count: skipped })}</Typography>
        )}
        {action === 'stop' && <Typography variant="body2" color="error">{t('bulkPower.stopWarning')}</Typography>}
        <Box sx={{ px: 0.5 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minHeight: 20 }}>
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>
              {t('bulkPower.perNode')}: <Box component="span" sx={{ fontWeight: 600, color: 'text.primary' }}>{perNode}</Box>
            </Typography>
            <Tooltip title={t('bulkPower.perNodeHelp')}>
              <Box component="i" className="ri-information-line" aria-label={t('bulkPower.perNodeHelp')} sx={{ fontSize: 14, color: 'text.secondary', cursor: 'help' }} />
            </Tooltip>
          </Box>
          <Slider
            size="small"
            value={perNode}
            min={BULK_POWER_PER_NODE_MIN}
            max={BULK_POWER_PER_NODE_MAX}
            step={1}
            marks
            valueLabelDisplay="auto"
            onChange={(_e, v) => setPerNode(v as number)}
            slotProps={{ input: { 'aria-label': t('bulkPower.perNode') } }}
          />
        </Box>
      </Stack>
    </GuestBatchDialog>
  )
}

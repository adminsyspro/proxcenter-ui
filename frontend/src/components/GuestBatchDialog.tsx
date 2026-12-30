'use client'

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import {
  Box, Button, Chip, Collapse, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Pagination,
  Stack, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'

import { StatusIcon } from '@/app/(dashboard)/infrastructure/inventory/components/TreeIcons'
import { MIGRATION_CHIP_COLORS, countBulkJobs, migrationChipTone, orderBulkJobs } from '@/app/(dashboard)/infrastructure/inventory/bulkJobList'
import { useToast } from '@/contexts/ToastContext'
import { bulkPowerMessage, bulkPowerSeverity } from '@/lib/inventory/bulkGuestPower'
import type { BatchGuest, BulkGuestStatus, GuestBatchOptions, GuestBatchOutcome } from '@/lib/inventory/guestBatch'

// The dialog of an action on a hand-picked set of guests (power roadmap#197,
// tags ui#1630): the operator confirms, then follows every guest until it is
// done. Closing the dialog leaves the batch running; its verdict then comes as
// a toast.

export type GuestBatchTarget = BatchGuest & { name?: string; status?: string }

const PAGE_SIZE = 8

type Row = { vmid: string; index: number; status: BulkGuestStatus; error?: string; warning?: string }

function GuestLine({ guest, row, powerState, testId }: Readonly<{ guest: GuestBatchTarget; row: Row; powerState?: string; testId: string }>) {
  const t = useTranslations()
  const [open, setOpen] = useState(false)
  const colors = MIGRATION_CHIP_COLORS[migrationChipTone(row.status)]
  const detail = row.error || row.warning

  return (
    <Box data-testid={testId} sx={{ borderBottom: '1px solid', borderColor: 'divider' }}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', minHeight: 36, px: 1 }}>
        <StatusIcon type="vm" vmType={guest.type} status={powerState} size={16} />
        <Typography variant="body2" noWrap sx={{ flex: 1, minWidth: 0 }}>
          {guest.name || guest.vmid}
          <Box component="span" sx={{ color: 'text.secondary', ml: 0.75 }}>{guest.vmid} · {guest.node}</Box>
        </Typography>
        <Chip size="small" label={t(`bulkPower.status.${row.status}`)} sx={{ height: 20, fontSize: 11, bgcolor: colors.bg, color: colors.fg }} />
        <Box sx={{ width: 28, display: 'flex', justifyContent: 'center' }}>
          {detail && (
            <IconButton size="small" aria-label={t('bulkPower.showDetail')} onClick={() => setOpen(o => !o)}>
              <i className={open ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'} style={{ fontSize: 16 }} />
            </IconButton>
          )}
        </Box>
      </Stack>
      {detail && (
        <Collapse in={open}>
          <Typography variant="caption" sx={{ color: row.error ? 'error.main' : 'warning.main', display: 'block', px: 1, pb: 1, pl: 4 }}>{detail}</Typography>
        </Collapse>
      )}
    </Box>
  )
}

export default function GuestBatchDialog<G extends GuestBatchTarget>({
  testId, guests, look, title, description, children, confirmLabel, confirmDisabled = false, run, powerState, onClose,
}: Readonly<{
  /** Prefix of the test ids. */
  testId: string
  guests: G[]
  look: { icon: string; color: 'primary' | 'success' | 'warning' | 'info' | 'error' }
  title: string
  /** What the batch does, in the toast of a dialog closed before the end. */
  description: string
  /** The confirmation step. */
  children: ReactNode
  confirmLabel: string
  confirmDisabled?: boolean
  run: (options: Required<Pick<GuestBatchOptions, 'onUpdate' | 'shouldContinue'>>) => Promise<GuestBatchOutcome>
  /** The power state shown for a guest; the one it had when picked by default. */
  powerState?: (guest: G, row: { status: BulkGuestStatus }) => string | undefined
  onClose: () => void
}>) {
  const t = useTranslations()
  const toast = useToast()
  const [phase, setPhase] = useState<'confirm' | 'running' | 'done'>('confirm')
  const [rows, setRows] = useState<Row[]>(() => guests.map((g, index) => ({ vmid: String(g.vmid), index, status: 'queued' })))
  const [page, setPage] = useState(1)
  const stopRef = useRef(false)
  const [stopping, setStopping] = useState(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true

    return () => { mountedRef.current = false }
  }, [])

  // Leaving the page drops the guests not sent yet: warn while the batch runs.
  useEffect(() => {
    if (phase !== 'running') return
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault() }

    globalThis.addEventListener('beforeunload', warn)

    return () => globalThis.removeEventListener('beforeunload', warn)
  }, [phase])

  const counts = useMemo(() => countBulkJobs(rows), [rows])
  const ordered = useMemo(() => orderBulkJobs(rows), [rows])
  const pages = Math.max(1, Math.ceil(ordered.length / PAGE_SIZE))

  const start = () => {
    setPhase('running')
    void run({
      shouldContinue: () => !stopRef.current,
      onUpdate: (index, result) => setRows(prev => prev.map(r => (r.index === index ? { ...r, status: result.status, error: result.error, warning: result.warning } : r))),
    }).then(outcome => {
      setPhase('done')
      setTimeout(() => { fetch('/api/v1/inventory/poll', { method: 'POST' }).catch(() => {}) }, 1500)
      // Closed meanwhile: the verdict still reaches the operator.
      if (!mountedRef.current) toast[bulkPowerSeverity(outcome)](bulkPowerMessage(outcome, description, t))
    })
  }

  const visible = ordered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)

  return (
    <Dialog open onClose={onClose} maxWidth="sm" fullWidth data-testid={`${testId}-dialog`}>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
        <Box sx={{ width: 40, height: 40, borderRadius: 2, display: 'flex', alignItems: 'center', justifyContent: 'center', bgcolor: `${look.color}.main`, color: 'common.white' }}>
          <i className={look.icon} style={{ fontSize: 22 }} />
        </Box>
        {title}
      </DialogTitle>
      <DialogContent>
        {phase === 'confirm' ? children : (
          <Stack spacing={1.5}>
            <Stack direction="row" spacing={1} sx={{ flexWrap: 'wrap' }} useFlexGap data-testid={`${testId}-counts`}>
              {(['completed', 'failed', 'active', 'queued', 'cancelled'] as const).filter(k => counts[k] > 0).map(k => {
                const name = t(`bulkPower.count.${k}`)

                return <Chip key={k} size="small" variant="outlined" label={`${name}: ${counts[k]}`} sx={{ height: 22, fontSize: 12 }} />
              })}
            </Stack>
            <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1, '& > :last-child': { borderBottom: 'none' } }}>
              {visible.map(row => {
                const guest = guests[row.index]

                return <GuestLine key={row.index} guest={guest} row={row} powerState={powerState ? powerState(guest, row) : guest.status} testId={`${testId}-row`} />
              })}
            </Box>
            {pages > 1 && <Pagination size="small" count={pages} page={page} onChange={(_e, p) => setPage(p)} sx={{ alignSelf: 'center' }} />}
            {phase === 'running' && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('bulkPower.closeKeepsRunning')}</Typography>}
          </Stack>
        )}
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        {phase === 'confirm' && (
          <>
            <Button color="inherit" onClick={onClose}>{t('common.cancel')}</Button>
            <Button variant="contained" color={look.color} disabled={confirmDisabled} onClick={start} data-testid={`${testId}-confirm`}>{confirmLabel}</Button>
          </>
        )}
        {phase === 'running' && (
          <Button color="inherit" disabled={stopping || counts.queued === 0} onClick={() => { stopRef.current = true; setStopping(true) }} data-testid={`${testId}-stop`}>
            {t('bulkPower.stopQueued')}
          </Button>
        )}
        {phase !== 'confirm' && <Button variant="contained" onClick={onClose} sx={{ ml: 'auto' }}>{t('common.close')}</Button>}
      </DialogActions>
    </Dialog>
  )
}

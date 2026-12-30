'use client'

import type { useTranslations } from 'next-intl'
import { Alert, Box, CircularProgress, Stack, Tooltip, Typography } from '@mui/material'

import type { ReportedSystemDrive } from '@/lib/migration/guest-space-report'

import { formatColdEndpoints, type ColdSourceReachState } from './ColdSourceReachability'

/**
 * What the dialog checked before an offline migration, in ONE panel: a short
 * line per check, the whole sentence in its tooltip. A check that holds the
 * launch also keeps its way out in sight. The warm panel shows the same lines.
 */

type T = ReturnType<typeof useTranslations>

export type CheckRow = {
  testId: string
  state: 'ok' | 'checking' | 'warning' | 'error'
  label: string
  detail: string
  /** The whole sentence, in the tooltip. */
  help?: string
  /** What to do, under the line: for a check that holds the launch. */
  fix?: string
}

const ICON = { ok: 'ri-checkbox-circle-fill', warning: 'ri-error-warning-fill', error: 'ri-close-circle-fill' } as const

export function CheckLine({ row }: Readonly<{ row: CheckRow }>) {
  return (
    <Box data-testid={row.testId} data-state={row.state} sx={{ display: 'flex', gap: 0.75, alignItems: 'flex-start' }}>
      {row.state === 'checking'
        ? <CircularProgress size={14} color="inherit" sx={{ my: '3px', mx: '1px', flexShrink: 0 }} />
        : <Box component="i" className={ICON[row.state]} sx={{ fontSize: 16, lineHeight: '20px', color: `${row.state === 'ok' ? 'success' : row.state}.main`, flexShrink: 0 }} />}
      <Box sx={{ minWidth: 0 }}>
        <Typography variant="body2">
          <Box component="span" sx={{ fontWeight: 600 }}>{row.label}</Box> · {row.detail}
          {row.help && (
            <Tooltip title={row.help}>
              <Box component="i" className="ri-information-line" tabIndex={0} role="img" sx={{ fontSize: 14, ml: 0.5, opacity: 0.75, verticalAlign: 'middle', cursor: 'help' }} />
            </Tooltip>
          )}
        </Typography>
        {row.fix && <Typography variant="caption" sx={{ display: 'block', color: 'text.primary' }}>{row.fix}</Typography>}
      </Box>
    </Box>
  )
}

export function MigrationChecksPanel({ rows }: Readonly<{ rows: Array<CheckRow | null> }>) {
  const shown = rows.filter((r): r is CheckRow => r !== null)

  if (shown.length === 0) return null
  const has = (state: CheckRow['state']) => shown.some(r => r.state === state)
  let severity: 'error' | 'warning' | 'info' | 'success' = 'success'
  if (has('error')) severity = 'error'
  else if (has('warning')) severity = 'warning'
  else if (has('checking')) severity = 'info'

  return (
    <Alert severity={severity} icon={false} sx={{ fontSize: 12, '& .MuiAlert-message': { width: '100%' } }} data-testid="mig-checks">
      <Stack spacing={0.75}>{shown.map(r => <CheckLine key={r.testId} row={r} />)}</Stack>
    </Alert>
  )
}

/** The conversion tools of the target node (or of every online node), all there. */
export function toolsReadyRow(t: T, node: string, allNodes: number | null): CheckRow {
  return {
    testId: 'mig-v2v-tools-ok',
    state: 'ok',
    label: 'virt-v2v',
    detail: allNodes === null ? t('inventoryPage.esxiMigration.checkToolsReady', { node }) : t('inventoryPage.esxiMigration.checkToolsReadyAll', { count: allNodes }),
  }
}

/** Can the target node reach the address the source disks are downloaded from. */
export function coldSourceRow(t: T, state: ColdSourceReachState | null, node: string): CheckRow | null {
  if (!state) return null
  const label = t('inventoryPage.esxiMigration.warmPrereqCopy')
  if (state.loading) {
    return { testId: 'mig-cold-source-checking', state: 'checking', label, detail: t('inventoryPage.esxiMigration.coldSourceRowChecking'), help: t('inventoryPage.esxiMigration.coldSourceChecking', { node }) }
  }
  const reach = state.reach
  if (!reach || reach.status === 'skipped') return null
  if (reach.status === 'error') {
    return { testId: 'mig-cold-source-error', state: 'warning', label, detail: t('inventoryPage.esxiMigration.coldSourceRowError'), help: t('inventoryPage.esxiMigration.coldSourceError', { node: reach.node, error: reach.error }) }
  }
  const endpoints = formatColdEndpoints(t, reach.endpoints, reach.status === 'blocked')
  if (reach.status === 'ok') {
    return { testId: 'mig-cold-source-ok', state: 'ok', label, detail: t('inventoryPage.esxiMigration.coldSourceRowOk', { endpoints }), help: t('inventoryPage.esxiMigration.coldSourceOk', { node: reach.node, endpoints }) }
  }

  return {
    testId: 'mig-cold-source-blocked',
    state: 'error',
    label,
    detail: t('inventoryPage.esxiMigration.coldSourceRowBlocked', { node: reach.node, endpoints }),
    help: t('inventoryPage.esxiMigration.coldSourceBlocked', { node: reach.node, endpoints }),
    fix: t('inventoryPage.esxiMigration.coldSourceRowBlockedFix'),
  }
}

/**
 * Free space of the system drive inside the source VM, as VMware Tools
 * reported it (discussion 1657): the conversion refuses a nearly full one, and
 * only finds out once the disks are copied. An offline migration is held; a
 * warm one is only warned, the drive can be freed before the cutover. So is a
 * Linux guest, whose reported figure leaves out the space reserved for root,
 * and a guest Tools reported nothing about (`unknownDrive`).
 */
export function guestSpaceRow(t: T, a: { system: ReportedSystemDrive | null; unknownDrive: string | null; warm: boolean }): CheckRow | null {
  const drive = a.system?.drive ?? a.unknownDrive
  if (!drive || a.system?.room === 'enough') return null
  const row = { testId: 'mig-guest-space', state: 'warning' as const, label: t('inventoryPage.esxiMigration.guestSpaceLabel', { drive }) }
  if (!a.system) {
    return { ...row, detail: t('inventoryPage.esxiMigration.guestSpaceRowUnknown'), help: t(a.warm ? 'inventoryPage.esxiMigration.guestSpaceUnknownWarm' : 'inventoryPage.esxiMigration.guestSpaceUnknown', { drive }) }
  }
  const values = { drive, free: Math.floor(a.system.freeMb), needed: a.system.neededMb }
  const detail = t('inventoryPage.esxiMigration.guestSpaceRow', values)
  if (a.system.room === 'unsure') return { ...row, detail, help: t('inventoryPage.esxiMigration.guestSpaceUnsure', values) }
  if (a.warm) return { ...row, detail, help: t('inventoryPage.esxiMigration.guestSpaceWarm', values) }

  return { ...row, state: 'error', detail, help: t('inventoryPage.esxiMigration.guestSpaceBlocked', values), fix: t('inventoryPage.esxiMigration.guestSpaceRowFix') }
}

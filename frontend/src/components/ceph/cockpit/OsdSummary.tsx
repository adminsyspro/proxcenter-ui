'use client'

import { Box } from '@mui/material'
import { useFormatter, useTranslations } from 'next-intl'

import { osdCell, type OsdIssue } from '@/lib/ceph/hostMap'
import { osdLatencyMs } from '@/lib/ceph/overview'
import type { CephOsd } from '@/lib/ceph/types'

import { TABULAR, usePercent } from './ui'

/** Latency of an OSD for display: "2 ms", or "- ms" when it was not measured (never "0 ms" for a missing reading). */
export function useLatencyLabel() {
  const t = useTranslations('cephCockpit')
  const format = useFormatter()

  return (osd: CephOsd) => {
    const ms = osdLatencyMs(osd)

    return t('overview.hostMap.latency', { ms: ms === null ? t('overview.missing') : format.number(ms, { maximumFractionDigits: 1 }) })
  }
}

/** Hover card of an OSD, the same in every view. `off`: its server is off, which Ceph takes some seconds to see. */
export default function OsdSummary({ osd, flags, issues, off = false }: Readonly<{ osd: CephOsd; flags: string[]; issues: OsdIssue[]; off?: boolean }>) {
  const t = useTranslations('cephCockpit')
  const percent = usePercent()
  const latency = useLatencyLabel()
  const cell = osdCell(osd, flags)
  const sep = t('ui.separator')
  const alive = off ? t('overview.servers.off') : t('overview.hostMap.up')

  return (
    <Box data-testid='osd-summary' sx={{ ...TABULAR, py: 0.25 }}>
      <Box sx={{ fontWeight: 700 }}>
        {osd.name || `osd.${osd.id}`}{sep}{osd.host}{osd.deviceClass && osd.deviceClass !== 'unknown' ? `${sep}${osd.deviceClass.toUpperCase()}` : ''}
      </Box>
      <Box>
        {[
          cell.down ? null : t('overview.hostMap.fill', { pct: percent(cell.fillRatio) }),
          cell.down ? t('overview.hostMap.down') : alive,
          cell.out ? t('overview.hostMap.out') : t('overview.hostMap.in'),
        ].filter(Boolean).join(sep)}
      </Box>
      {!cell.down && (
        <Box>
          {latency(osd)}
          {typeof osd.pgs === 'number' && <>{sep}{t('overview.hostMap.pgs', { count: osd.pgs })}</>}
        </Box>
      )}
      {flags.length > 0 && <Box>{t('overview.hostMap.flags', { flags: flags.join(t('ui.listSeparator')) })}</Box>}
      {issues.map(i => <Box key={i.code} sx={{ fontWeight: 600 }}>{i.code}</Box>)}
    </Box>
  )
}

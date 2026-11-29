'use client'

import React, { useEffect, useState } from 'react'

import { useTranslations } from 'next-intl'
import { Box, Typography, useTheme } from '@mui/material'
import type { Theme } from '@mui/material'
import { AreaChart, Area, Tooltip as RTooltip } from 'recharts'
import ChartContainer from '@/components/ChartContainer'

import type { ChartTooltipProps, DashboardPbs, DashboardPbsServer, Translator, WidgetComponentProps } from '../types'
import { widgetColors } from './themeColors'
import { mapTimeRange, sliceToRange, formatTime } from './timeRangeUtils'
import { formatSize, getGaugeColor } from './widgetFormat'
import { RingGauge } from './WidgetParts'
import FloatingTooltip from './FloatingTooltip'

/** One point of the PBS server RRD (/pbs/{id}/rrd). */
interface PbsRrdPoint {
  time: number
  diskread?: number
  diskwrite?: number
  netin?: number
  netout?: number
}

function IoTooltip({ active, payload, isDark }: ChartTooltipProps) {
  if (!active || !payload?.length) return null
  const time = formatTime(payload)
  const c = widgetColors(isDark)

  
return (
    <div style={{ background: c.tooltipBg, border: `1px solid ${c.tooltipBorder}`, borderRadius: 6, overflow: 'hidden', fontSize: '0.7143rem', minWidth: 90, color: c.tooltipText }}>
      <div style={{ background: '#3b82f6', color: '#fff', padding: '2px 8px', fontWeight: 700, fontSize: '0.6429rem', display: 'flex', alignItems: 'center', gap: 4 }}>
        <i className='ri-speed-line' style={{ fontSize: '0.7143rem' }} /> IO / NET {time && <span style={{ fontWeight: 400, opacity: 0.8, marginLeft: 'auto' }}>{time}</span>}
      </div>
      <div style={{ padding: '4px 8px' }}>
        {payload.map(e => (
          <div key={e.dataKey} style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 1 }}>
            <span style={{ color: e.color, fontWeight: 700 }}>{e.name}</span>
            <span style={{ fontFamily: '"JetBrains Mono", monospace' }}>{formatRate(e.value)}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function formatRate(bytes: number | null | undefined) {
  if (bytes == null || bytes === 0) return '0 B/s'
  if (bytes < 1024) return `${Math.round(bytes)} B/s`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB/s`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB/s`
  
return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB/s`
}

// ─── PBS Server Card ─────────────────────────────────────────────────────────
interface PbsCardProps {
  server: DashboardPbsServer
  theme: Theme
  t: Translator
  rrdData: PbsRrdPoint[]
}

function PbsCard({ server, theme, t, rrdData }: PbsCardProps) {
  const isDark = theme.palette.mode === 'dark'
  const c = widgetColors(isDark)
  const usagePct = server.usagePct || 0
  const hasErrors = (server.backupsError ?? 0) > 0

  const totalBackups = server.backups24h || 0
  const okBackups = server.backupsOk || 0
  const errorBackups = server.backupsError || 0
  const successRate = totalBackups > 0 ? Math.round((okBackups / totalBackups) * 100) : 100

  const verifyTotal = server.verifyTotal || 0
  const verifyOk = server.verifyOk || 0
  const verifyError = server.verifyError || 0

  const hasRrd = rrdData && rrdData.length > 2

  return (
    <Box
      sx={{
        bgcolor: isDark ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.03)',
        border: '1px solid', borderColor: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)',
        borderRadius: 'var(--proxcenter-card-radius)', p: 1.5, display: 'flex', flexDirection: 'column',
        transition: 'box-shadow 0.2s ease, border-color 0.2s ease',
        '&:hover': { borderColor: c.surfaceActive, boxShadow: isDark ? '0 2px 8px rgba(0,0,0,0.3)' : '0 2px 8px rgba(0,0,0,0.08)' },
      }}
    >
      {/* Header */}
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mb: 0.5 }}>
        <Box sx={{ position: 'relative', width: 18, height: 18, flexShrink: 0 }}>
          <i className='ri-shield-check-line' style={{ fontSize: '1.1429rem', opacity: 0.6 }} />
          <Box sx={{
            position: 'absolute', bottom: -1, right: -1, width: 7, height: 7, borderRadius: '50%',
            bgcolor: hasErrors ? '#f44336' : '#4caf50',
            border: '1.5px solid', borderColor: c.dotBorder
          }} />
        </Box>
        <Typography sx={{ fontSize: '0.8571rem', fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
          {server.name}
        </Typography>
        <Typography sx={{ fontSize: '0.6429rem', opacity: 0.65, fontFamily: '"JetBrains Mono", monospace' }}>
          {server.datastores} DS
        </Typography>
      </Box>

      {/* Gauges + Stats centered */}
      <Box sx={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 2 }}>
        {/* Gauges: Storage + Backup success rate */}
        <Box sx={{ display: 'flex', justifyContent: 'space-around' }}>
          <RingGauge value={usagePct} label={t('storage.title')} size={56} strokeWidth={5} color={getGaugeColor(usagePct)} sublabel={`${formatSize(server.totalUsed)} / ${formatSize(server.totalSize)}`} isDark={isDark} />
          <RingGauge value={successRate} label="Backups" size={56} strokeWidth={5} color={successRate >= 100 ? '#4caf50' : successRate >= 80 ? '#ff9800' : '#f44336'} sublabel={`${okBackups}/${totalBackups}`} isDark={isDark} />
        </Box>

        {/* Stats: OK / Failed / Verify */}
        <Box sx={{ display: 'flex', justifyContent: 'space-around', gap: 0.5 }}>
          <Box sx={{ textAlign: 'center' }}>
            <Typography sx={{ fontSize: '0.9286rem', fontWeight: 800, fontFamily: '"JetBrains Mono", monospace', color: '#4caf50', lineHeight: 1 }}>
              {okBackups}
            </Typography>
            <Typography sx={{ fontSize: '0.5714rem', opacity: 0.7, fontWeight: 700, textTransform: 'uppercase' }}>OK 24h</Typography>
          </Box>
          <Box sx={{ textAlign: 'center' }}>
            <Typography sx={{ fontSize: '0.9286rem', fontWeight: 800, fontFamily: '"JetBrains Mono", monospace', color: errorBackups > 0 ? '#f44336' : 'text.disabled', lineHeight: 1 }}>
              {errorBackups}
            </Typography>
            <Typography sx={{ fontSize: '0.5714rem', opacity: 0.7, fontWeight: 700, textTransform: 'uppercase' }}>{t('jobs.failed')}</Typography>
          </Box>
          <Box sx={{ textAlign: 'center' }}>
            <Typography sx={{ fontSize: '0.9286rem', fontWeight: 800, fontFamily: '"JetBrains Mono", monospace', color: verifyError > 0 ? '#ff9800' : '#2196f3', lineHeight: 1 }}>
              {verifyOk}{verifyError > 0 && <span style={{ color: '#f44336', fontSize: '0.7143rem' }}>/{verifyError}</span>}
            </Typography>
            <Typography sx={{ fontSize: '0.5714rem', opacity: 0.7, fontWeight: 700, textTransform: 'uppercase' }}>
              <i className='ri-verified-badge-fill' style={{ fontSize: '0.5714rem', marginRight: 2 }} />Verify
            </Typography>
          </Box>
        </Box>
      </Box>

      {/* Sparklines pushed to bottom */}
      <Box sx={{ mt: 'auto' }}>
        <Typography sx={{ fontSize: '0.5714rem', opacity: 0.65, fontWeight: 700, textTransform: 'uppercase', mb: 0.25 }}>IO / NET</Typography>
        <Box sx={{ height: 80, width: '100%', mb: 1 }}>
          {hasRrd ? (
            <ChartContainer>
              <AreaChart data={rrdData} margin={{ top: 2, right: 2, left: 2, bottom: 2 }}>
                <RTooltip isAnimationActive={false} content={<FloatingTooltip><IoTooltip isDark={isDark} /></FloatingTooltip>} wrapperStyle={{ backgroundColor: 'transparent', zIndex: 10 }} cursor={{ stroke: '#3b82f6', strokeWidth: 1, strokeDasharray: '3 3' }} />
                <Area type="monotone" dataKey="diskread" name="Disk R" stroke="#ab47bc" fill="#ab47bc" fillOpacity={0.6} strokeWidth={1.2} dot={false} isAnimationActive={false} />
                <Area type="monotone" dataKey="diskwrite" name="Disk W" stroke="#ec4899" fill="#ec4899" fillOpacity={0.6} strokeWidth={1.2} dot={false} isAnimationActive={false} />
                <Area type="monotone" dataKey="netin" name="Net In" stroke="#4caf50" fill="#4caf50" fillOpacity={0.6} strokeWidth={1} dot={false} isAnimationActive={false} />
                <Area type="monotone" dataKey="netout" name="Net Out" stroke="#f97316" fill="#f97316" fillOpacity={0.6} strokeWidth={1} dot={false} isAnimationActive={false} />
              </AreaChart>
            </ChartContainer>
          ) : (
            <Box sx={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', opacity: 0.15 }}>
              <Typography sx={{ fontSize: '0.6429rem' }}>...</Typography>
            </Box>
          )}
        </Box>
      </Box>
    </Box>
  )
}

// ─── Main Widget ─────────────────────────────────────────────────────────────
function PbsOverviewWidget({ data, timeRange }: WidgetComponentProps) {
  const t = useTranslations()
  const theme = useTheme()
  const pbs: Partial<DashboardPbs> = data?.pbs || {}
  const servers = pbs.serverDetails || []
  const [rrdByServer, setRrdByServer] = useState<Record<string, PbsRrdPoint[]>>({})

  const serversKey = servers.map(s => s.id).join(',')

  // Fetch RRD data for each PBS server
  useEffect(() => {
    if (!servers.length) return
    const controller = new AbortController()
    let cancelled = false

    void Promise.all(
      servers.map(async (server) => {
        try {
          const res = await fetch(
            `/api/v1/pbs/${encodeURIComponent(server.id)}/rrd?timeframe=${mapTimeRange(timeRange).rrdTimeframe}`,
            { cache: 'no-store', signal: controller.signal }
          )

          if (!res.ok) return null
          const json = await res.json()
          const rows: Array<PbsRrdPoint | null> = json?.data || []
          const points = sliceToRange(rows.filter((p): p is PbsRrdPoint => Boolean(p && p.time)), timeRange)

          
return { id: server.id, data: points }
        } catch { return null }
      })
    ).then(results => {
      if (cancelled) return
      const map: Record<string, PbsRrdPoint[]> = {}

      for (const r of results) { if (r && r.data.length > 0) map[r.id] = r.data }
      setRrdByServer(map)
    })

    return () => { cancelled = true; controller.abort() }
  }, [serversKey, timeRange]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!pbs.servers || pbs.servers === 0) {
    return (
      <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', opacity: 0.65 }}>
        <i className='ri-shield-check-line' style={{ fontSize: '2rem', marginBottom: 4 }} />
        <Typography variant='caption'>{t('common.noData')}</Typography>
      </Box>
    )
  }

  return (
    <Box sx={{
      height: '100%', overflow: 'auto',
      display: 'grid',
      gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
      gridAutoRows: '1fr',
      gap: 1, p: 0.5,
    }}>
      {servers.map((server, idx) => (
        <PbsCard key={server.id || idx} server={server} theme={theme} t={t} rrdData={rrdByServer[server.id] || []} />
      ))}
    </Box>
  )
}

export default React.memo(PbsOverviewWidget)

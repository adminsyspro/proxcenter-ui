'use client'

import { useId, useState } from 'react'

import { useTranslations } from 'next-intl'
import { Box, CircularProgress, Typography, alpha } from '@mui/material'
import { useTheme } from '@mui/material/styles'
import { Area, AreaChart, CartesianGrid, Tooltip as RechartsTooltip, XAxis, YAxis } from 'recharts'

import ChartContainer from '@/components/ChartContainer'
import { useSWRFetch } from '@/hooks/useSWRFetch'
import { formatRrdTick, formatRrdTooltipTs } from '@/app/(dashboard)/infrastructure/inventory/helpers'

import type { VdiLoadHistory, VdiLoadTimeframe } from '../types'
import { Panel } from './shared'

const GIB = 1024 ** 3
const TIMEFRAMES: VdiLoadTimeframe[] = ['hour', 'day', 'week']

/** Same selector look as the RRD charts of the inventory. */
function TimeframeSelector({ value, onChange }: { value: VdiLoadTimeframe; onChange: (tf: VdiLoadTimeframe) => void }) {
  const t = useTranslations('vdi')

  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.25 }}>
      {TIMEFRAMES.map(tf => (
        <Box
          key={tf}
          role='button'
          tabIndex={0}
          data-testid={`vdi-load-tf-${tf}`}
          onClick={() => onChange(tf)}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onChange(tf) } }}
          sx={{
            px: 0.8, py: 0.2, borderRadius: 0.5, cursor: 'pointer',
            fontSize: '0.65rem', fontWeight: 700, lineHeight: 1.4,
            bgcolor: value === tf ? 'primary.main' : 'transparent',
            color: value === tf ? 'primary.contrastText' : 'text.secondary',
            opacity: value === tf ? 1 : 0.5,
            '&:hover': { opacity: 1 },
          }}
        >
          {t(`overview.loadTf.${tf}`)}
        </Box>
      ))}
    </Box>
  )
}

/** vCPU and RAM the VDI desktops consumed over time, summed from their Proxmox RRD. Fetched only while mounted (Overview tab). */
export function LoadChart() {
  const t = useTranslations('vdi')
  const theme = useTheme()
  // Unique per chart: two overviews on a page must not share a gradient. Colons are not safe in url(#...).
  const uid = useId().replace(/:/g, '')
  const cpuGrad = `vdi-load-cpu-${uid}`
  const ramGrad = `vdi-load-ram-${uid}`
  const [tf, setTf] = useState<VdiLoadTimeframe>('day')
  const { data, error } = useSWRFetch<{ data: VdiLoadHistory }>(`/api/v1/vdi/overview/load?timeframe=${tf}`, { refreshInterval: 120_000 })
  const history = data?.data
  // The series of another timeframe stays on screen only while the new one loads: it is labelled by its own timeframe.
  const shown = history?.timeframe ?? tf
  const rows = (history?.points ?? []).map(p => ({ t: p.time * 1000, vcpu: p.vcpu, ram: p.memBytes / GIB }))
  const cpuColor = theme.palette.primary.main
  const ramColor = theme.palette.success.main
  const axis = { fontSize: 10, fill: theme.palette.text.secondary }

  return (
    <Panel title={t('overview.loadTitle')} testId='vdi-load' action={<TimeframeSelector value={tf} onChange={setTf} />}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
        {[{ label: t('overview.loadVcpu'), color: cpuColor }, { label: t('overview.loadRam'), color: ramColor }].map(l => (
          <Box key={l.label} sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
            <Box sx={{ width: 10, height: 3, borderRadius: 1, bgcolor: l.color }} />
            <Typography variant='caption' sx={{ color: 'text.secondary' }}>{l.label}</Typography>
          </Box>
        ))}
        {history && history.missing > 0 && (
          <Typography variant='caption' sx={{ ml: 'auto', color: 'warning.main' }} data-testid='vdi-load-missing'>{t('overview.loadMissing', { count: history.missing })}</Typography>
        )}
      </Box>
      {rows.length > 0 ? (
        <Box sx={{ height: 220, minWidth: 0, minHeight: 220 }} data-testid='vdi-load-chart'>
          <ChartContainer>
            <AreaChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
              <defs>
                {[{ id: cpuGrad, color: cpuColor }, { id: ramGrad, color: ramColor }].map(g => (
                  <linearGradient key={g.id} id={g.id} x1='0' y1='0' x2='0' y2='1'>
                    <stop offset='0%' stopColor={g.color} stopOpacity={0.35} />
                    <stop offset='100%' stopColor={g.color} stopOpacity={0} />
                  </linearGradient>
                ))}
              </defs>
              <CartesianGrid strokeDasharray='3 3' stroke={alpha(theme.palette.divider, 0.5)} vertical={false} />
              <XAxis dataKey='t' type='number' domain={['dataMin', 'dataMax']} scale='time' tickFormatter={v => formatRrdTick(Number(v), shown)} minTickGap={40} tick={axis} axisLine={{ stroke: theme.palette.divider }} tickLine={false} />
              <YAxis yAxisId='cpu' domain={[0, (max: number) => Math.max(Math.ceil(max), 1)]} allowDecimals={false} tick={axis} axisLine={false} tickLine={false} width={36} />
              <YAxis yAxisId='ram' orientation='right' domain={[0, (max: number) => Math.max(Math.ceil(max), 1)]} allowDecimals={false} tickFormatter={v => `${v} ${t('overview.gib')}`} tick={axis} axisLine={false} tickLine={false} width={56} />
              <RechartsTooltip
                wrapperStyle={{ backgroundColor: 'transparent', boxShadow: 'none' }}
                content={({ active, payload, label }) => {
                  if (!active || !payload?.length) return null
                  const p = payload[0].payload as { vcpu: number; ram: number }

                  return (
                    <Box sx={{ bgcolor: 'background.paper', border: 1, borderColor: 'divider', borderRadius: 1, px: 1.5, py: 1, fontSize: 11, minWidth: 160, boxShadow: '0 4px 14px rgba(0,0,0,0.15)' }}>
                      <Typography variant='caption' sx={{ display: 'block', opacity: 0.6 }}>{formatRrdTooltipTs(Number(label), shown)}</Typography>
                      <Typography variant='caption' sx={{ display: 'block', color: cpuColor, fontWeight: 600 }}>{`${t('overview.loadVcpu')}: ${p.vcpu.toFixed(1)}`}</Typography>
                      <Typography variant='caption' sx={{ display: 'block', color: ramColor, fontWeight: 600 }}>{`${t('overview.loadRam')}: ${p.ram.toFixed(1)} ${t('overview.gib')}`}</Typography>
                    </Box>
                  )
                }}
              />
              <Area yAxisId='cpu' type='monotone' dataKey='vcpu' stroke={cpuColor} fill={`url(#${cpuGrad})`} strokeWidth={1.5} dot={false} isAnimationActive={false} />
              <Area yAxisId='ram' type='monotone' dataKey='ram' stroke={ramColor} fill={`url(#${ramGrad})`} strokeWidth={1.5} dot={false} isAnimationActive={false} />
            </AreaChart>
          </ChartContainer>
        </Box>
      ) : (
        <Box sx={{ height: 220, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          {error || history
            ? <Typography variant='body2' sx={{ color: 'text.secondary' }}>{error ? t('overview.loadSeriesError') : t('overview.loadEmpty')}</Typography>
            : <CircularProgress size={24} data-testid='vdi-load-loading' />}
        </Box>
      )}
    </Panel>
  )
}

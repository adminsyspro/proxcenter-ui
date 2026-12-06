'use client'

import { useLocale, useTranslations } from 'next-intl'
import { Box, Typography, alpha } from '@mui/material'
import { useTheme } from '@mui/material/styles'
import { Bar, BarChart, CartesianGrid, Cell, Pie, PieChart, Tooltip as RechartsTooltip, XAxis, YAxis } from 'recharts'

import ChartContainer from '@/components/ChartContainer'

import type { VdiOverviewData } from '../types'
import { Panel, STATE_ORDER, stateColor } from './shared'

const tooltipBox = { bgcolor: 'background.paper', border: 1, borderColor: 'divider', borderRadius: 2, px: 1.5, py: 1, fontSize: 11, color: 'text.primary' } as const

/** Desktops by state as a ring with the total in its middle, and its legend. */
export function StateRing({ desktops }: { desktops: VdiOverviewData['desktops'] }) {
  const t = useTranslations('vdi')
  const theme = useTheme()
  const total = Object.values(desktops).reduce((a, b) => a + b, 0)
  const data = STATE_ORDER.filter(s => desktops[s] > 0).map(s => ({ state: s, value: desktops[s] }))

  return (
    <Panel title={t('overview.stateRing')}>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 3, flex: 1 }}>
        <Box sx={{ position: 'relative', width: 140, height: 140, flexShrink: 0 }} data-testid='vdi-chart-ring'>
          <ChartContainer height={140} width={140}>
            <PieChart>
              <Pie data={total > 0 ? data : [{ state: 'none', value: 1 }]} dataKey='value' innerRadius={46} outerRadius={64} paddingAngle={total > 0 ? 2 : 0} stroke='none' isAnimationActive={false}>
                {(total > 0 ? data : [{ state: 'none', value: 1 }]).map(d => (
                  <Cell key={d.state} fill={d.state === 'none' ? alpha(theme.palette.text.primary, 0.08) : stateColor(theme, d.state as (typeof STATE_ORDER)[number])} />
                ))}
              </Pie>
            </PieChart>
          </ChartContainer>
          <Box sx={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}>
            <Typography variant='h5' sx={{ fontWeight: 700 }}>{total}</Typography>
          </Box>
        </Box>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 130 }}>
          {STATE_ORDER.map(s => (
            <Box key={s} sx={{ display: 'flex', alignItems: 'center', gap: 1, opacity: desktops[s] > 0 ? 1 : 0.45 }}>
              <Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: stateColor(theme, s), flexShrink: 0 }} />
              <Typography variant='caption' noWrap sx={{ color: 'text.secondary' }}>{t(`overview.states.${s}`)}</Typography>
              <Typography variant='caption' sx={{ fontWeight: 600, ml: 'auto', pl: 1, fontVariantNumeric: 'tabular-nums' }}>{desktops[s]}</Typography>
            </Box>
          ))}
        </Box>
      </Box>
    </Panel>
  )
}

/** Concurrent sessions per hour over the last 24 hours, as bars like the DRS charts. */
export function SessionsCurve({ points, peak }: { points: VdiOverviewData['sessions24h']; peak: number }) {
  const t = useTranslations('vdi')
  const locale = useLocale()
  const theme = useTheme()
  const data = points.map(p => ({ time: new Date(p.hour).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }), concurrent: p.concurrent }))

  return (
    <Panel title={t('overview.sessionsCurve')} action={<Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('overview.peak', { count: peak })}</Typography>}>
      <Box sx={{ height: 140, minWidth: 0, flex: 1, minHeight: 140 }} data-testid='vdi-chart-curve'>
        <ChartContainer>
          <BarChart data={data} barCategoryGap='15%' margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
            <CartesianGrid strokeDasharray='3 3' stroke={alpha(theme.palette.divider, 0.5)} vertical={false} />
            <XAxis dataKey='time' interval={3} tick={{ fontSize: 10, fill: theme.palette.text.secondary }} axisLine={{ stroke: theme.palette.divider }} tickLine={false} />
            <YAxis allowDecimals={false} domain={[0, (max: number) => Math.max(max, 1)]} tick={{ fontSize: 10, fill: theme.palette.text.secondary }} axisLine={false} tickLine={false} width={28} />
            <RechartsTooltip
              cursor={false}
              wrapperStyle={{ backgroundColor: 'transparent', boxShadow: 'none' }}
              content={({ active, payload }) => {
                if (!active || !payload?.[0]) return null
                const d = payload[0].payload

                return <Box sx={tooltipBox}><b>{d.time}</b>{` · ${t('overview.sessionsLabel')}: ${d.concurrent}`}</Box>
              }}
            />
            <Bar dataKey='concurrent' fill={theme.palette.primary.main} fillOpacity={0.75} radius={[3, 3, 0, 0]} maxBarSize={22} isAnimationActive={false} />
          </BarChart>
        </ChartContainer>
      </Box>
    </Panel>
  )
}

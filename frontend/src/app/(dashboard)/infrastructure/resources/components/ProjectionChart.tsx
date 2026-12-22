'use client'

import { useState } from 'react'
import {
  Box,
  Card,
  CardContent,
  Skeleton,
  Stack,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
  useTheme,
} from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import { XAxis, YAxis, Tooltip as RTooltip, ReferenceLine, ComposedChart, Line, Area } from 'recharts'
import ChartContainer from '@/components/ChartContainer'

import { getDateLocale } from '@/lib/i18n/date'
import type { ResourceTrend } from '../types'
import { COLORS } from '../constants'
import { HISTORY_WINDOW_DAYS, effectiveWindow, isHistoryWindowDays, isWindowUseful, type HistoryWindowDays } from '../algorithms/historyWindow'
import { InsightsIcon } from './icons'

export default function ProjectionChart({ data, loading, period, windowDays, availableDays, onWindowDaysChange }: {
  data: ResourceTrend[]
  loading?: boolean
  period?: { start: string | null; end: string | null; daysCount: number } | null
  windowDays?: HistoryWindowDays
  // Days of history the overview returned, before the window is applied
  availableDays?: number
  onWindowDaysChange?: (days: HistoryWindowDays) => void
}) {
  const theme = useTheme()
  const t = useTranslations()
  const dateLocale = getDateLocale(useLocale())
  const [selectedResource, setSelectedResource] = useState<'all' | 'cpu' | 'ram' | 'storage'>('all')

  if (loading) {
    return (
      <Card variant="outlined" sx={{ height: '100%' }}>
        <CardContent>
          <Skeleton variant="text" width="50%" height={32} sx={{ mb: 2 }} />
          <Skeleton variant="rectangular" height={300} sx={{ borderRadius: 2 }} />
        </CardContent>
      </Card>
    )
  }

  const historicalCount = Math.max(0, data.length - 30)
  const historyDays = availableDays ?? Number.POSITIVE_INFINITY
  const shortHistory = HISTORY_WINDOW_DAYS.some(days => !isWindowUseful(days, historyDays))

  const formatPeriod = () => {
    if (!period || !period.start || !period.end) return ''
    const startDate = new Date(period.start)
    const endDate = new Date(period.end)
    const formatOptions: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' }
    return `${startDate.toLocaleDateString(dateLocale, formatOptions)} → ${endDate.toLocaleDateString(dateLocale, formatOptions)}`
  }

  return (
    <Card variant="outlined" sx={{ height: '100%' }}>
      <CardContent>
        <Stack direction="row" sx={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', mb: 2 }} useFlexGap spacing={1}>
          <Stack direction="row" sx={{ alignItems: 'center' }} spacing={1}>
            <InsightsIcon sx={{ color: COLORS.primary }} />
            <Typography variant="h6" sx={{ fontWeight: 700 }}>
              {t('resources.evolutionProjections')}
              {period && period.start && (
                <Typography component="span" variant="body2" sx={{ ml: 1, color: 'text.secondary', fontWeight: 400 }}>
                  ({formatPeriod()}, {period.daysCount}{t('resources.daysUnit')})
                </Typography>
              )}
            </Typography>
          </Stack>
          <Stack direction="row" spacing={1} sx={{ flexWrap: 'wrap', justifyContent: 'flex-end' }} useFlexGap>
          {windowDays !== undefined && onWindowDaysChange && (
            <ToggleButtonGroup
              value={effectiveWindow(windowDays, historyDays)}
              exclusive
              onChange={(_, v) => { if (isHistoryWindowDays(v)) onWindowDaysChange(v) }}
              size="small"
              aria-label={t('resources.historyWindow')}
              title={shortHistory ? t('resources.historyAvailable', { days: availableDays ?? 0 }) : t('resources.historyWindow')}
            >
              {HISTORY_WINDOW_DAYS.map(days => (
                <ToggleButton key={days} value={days} disabled={!isWindowUseful(days, historyDays)} sx={{ px: 1.5, py: 0.5, textTransform: 'none' }}>{`${days}${t('resources.daysUnit')}`}</ToggleButton>
              ))}
            </ToggleButtonGroup>
          )}
          <ToggleButtonGroup value={selectedResource} exclusive onChange={(_, v) => v && setSelectedResource(v)} size="small">
            <ToggleButton value="all" sx={{ px: 1.5, py: 0.5, textTransform: 'none' }}>{t('resources.filterAll')}</ToggleButton>
            <ToggleButton value="cpu" sx={{ px: 1.5, py: 0.5, textTransform: 'none' }}>CPU</ToggleButton>
            <ToggleButton value="ram" sx={{ px: 1.5, py: 0.5, textTransform: 'none' }}>RAM</ToggleButton>
            <ToggleButton value="storage" sx={{ px: 1.5, py: 0.5, textTransform: 'none' }}>{t('resources.storageLabel')}</ToggleButton>
          </ToggleButtonGroup>
          </Stack>
        </Stack>

        <Box sx={{ width: '100%', height: 320 }}>
          <ChartContainer>
            <ComposedChart data={data}>
              <defs>
                <linearGradient id="cpuGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor={COLORS.cpu} stopOpacity={0.2} />
                  <stop offset="95%" stopColor={COLORS.cpu} stopOpacity={0} />
                </linearGradient>
                <linearGradient id="ramGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor={COLORS.ram} stopOpacity={0.2} />
                  <stop offset="95%" stopColor={COLORS.ram} stopOpacity={0} />
                </linearGradient>
                <linearGradient id="storageGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor={COLORS.storage} stopOpacity={0.2} />
                  <stop offset="95%" stopColor={COLORS.storage} stopOpacity={0} />
                </linearGradient>
              </defs>
              <XAxis dataKey="t" tick={{ fontSize: 10 }} interval="preserveStartEnd" tickLine={false} axisLine={{ stroke: theme.palette.divider }} />
              <YAxis domain={[0, 100]} tick={{ fontSize: 10 }} tickFormatter={v => `${v}%`} tickLine={false} axisLine={{ stroke: theme.palette.divider }} />
              <RTooltip contentStyle={{ background: theme.palette.background.paper, border: `1px solid ${theme.palette.divider}`, borderRadius: 8 }} formatter={(v: any, name: string) => [`${Number(v).toFixed(1)}%`, name]} />
              <ReferenceLine y={90} stroke={COLORS.error} strokeDasharray="5 5" strokeOpacity={0.5} />
              {historicalCount > 0 && <ReferenceLine x={data[historicalCount - 1]?.t} stroke={theme.palette.divider} strokeDasharray="3 3" label={{ value: `${t('resources.projection')} →`, position: 'top', fontSize: 10, fill: theme.palette.text.secondary }} />}

              {(selectedResource === 'all' || selectedResource === 'cpu') && (
                <>
                  <Area type="monotone" dataKey="cpu" name="CPU" stroke={COLORS.cpu} strokeWidth={2} fill="url(#cpuGrad)" dot={false} />
                  <Line type="monotone" dataKey="cpuProjection" name={t('resources.cpuProjected')} stroke={COLORS.cpu} strokeWidth={2} strokeDasharray="6 4" dot={false} opacity={0.8} />
                </>
              )}
              {(selectedResource === 'all' || selectedResource === 'ram') && (
                <>
                  <Area type="monotone" dataKey="ram" name="RAM" stroke={COLORS.ram} strokeWidth={2} fill="url(#ramGrad)" dot={false} />
                  <Line type="monotone" dataKey="ramProjection" name={t('resources.ramProjected')} stroke={COLORS.ram} strokeWidth={2} strokeDasharray="6 4" dot={false} opacity={0.8} />
                </>
              )}
              {(selectedResource === 'all' || selectedResource === 'storage') && (
                <>
                  <Area type="monotone" dataKey="storage" name={t('resources.storageLabel')} stroke={COLORS.storage} strokeWidth={2} fill="url(#storageGrad)" dot={false} />
                  <Line type="monotone" dataKey="storageProjection" name={t('resources.storageProjected')} stroke={COLORS.storage} strokeWidth={2} strokeDasharray="6 4" dot={false} opacity={0.8} />
                </>
              )}
            </ComposedChart>
          </ChartContainer>
        </Box>

        <Stack direction="row" spacing={3} sx={{ justifyContent: 'center', mt: 2 }}>
          {(selectedResource === 'all' || selectedResource === 'cpu') && <Stack direction="row" sx={{ alignItems: 'center' }} spacing={0.75}><Box sx={{ width: 12, height: 3, bgcolor: COLORS.cpu, borderRadius: 1 }} /><Typography variant="caption">CPU</Typography></Stack>}
          {(selectedResource === 'all' || selectedResource === 'ram') && <Stack direction="row" sx={{ alignItems: 'center' }} spacing={0.75}><Box sx={{ width: 12, height: 3, bgcolor: COLORS.ram, borderRadius: 1 }} /><Typography variant="caption">RAM</Typography></Stack>}
          {(selectedResource === 'all' || selectedResource === 'storage') && <Stack direction="row" sx={{ alignItems: 'center' }} spacing={0.75}><Box sx={{ width: 12, height: 3, bgcolor: COLORS.storage, borderRadius: 1 }} /><Typography variant="caption">{t('resources.storageLabel')}</Typography></Stack>}
          <Stack direction="row" sx={{ alignItems: 'center' }} spacing={0.75}><Box sx={{ width: 12, height: 2, borderTop: '2px dashed', borderColor: 'text.secondary' }} /><Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('resources.projection')}</Typography></Stack>
        </Stack>
      </CardContent>
    </Card>
  )
}

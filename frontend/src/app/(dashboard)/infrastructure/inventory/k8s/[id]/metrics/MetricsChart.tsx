'use client'
import { useMemo } from 'react'
import { Box, Typography, useTheme } from '@mui/material'
import { useLocale } from 'next-intl'
import { CartesianGrid, Line, LineChart, ReferenceLine, Tooltip as RTooltip, XAxis, YAxis } from 'recharts'
import ChartContainer from '@/components/ChartContainer'
import { widgetColors } from '@/components/dashboard/widgets/themeColors'
import { nodeColor } from '@/lib/k8s/overview/nodeHistory'
import type { Series } from '@/lib/k8s/metrics/series'
import type { Period } from '@/lib/k8s/metrics/promql'
import { formatOf } from './format'

export interface Threshold { value: number; label: string; tone: 'request' | 'limit' }
export interface Mark { at: number; label: string; tone: 'restart' | 'oom' }

/** Series spread on one row per instant; each series under an index key, since a pod name may hold dots. */
function rowsOf(series: Series[]): Record<string, number>[] {
  const byTime = new Map<number, Record<string, number>>()
  series.forEach((s, i) => {
    for (const [t, v] of s.points) {
      const row = byTime.get(t) ?? { time: t }
      row[`s${i}`] = v
      byTime.set(t, row)
    }
  })
  return [...byTime.values()].sort((a, b) => a.time - b.time)
}

function ChartTooltip({ active, payload, label, unit }: {
  active?: boolean
  payload?: ReadonlyArray<{ dataKey?: string | number; name?: string | number; value?: unknown; color?: string }>
  label?: unknown
  unit: 'cpu' | 'memory'
}) {
  const locale = useLocale()
  const theme = useTheme()
  const c = widgetColors(theme.palette.mode === 'dark')
  if (!active || !payload?.length) return null
  const fmt = formatOf(unit)
  const rows = [...payload].sort((a, b) => Number(b.value) - Number(a.value)).slice(0, 12)
  return (
    <Box sx={{ bgcolor: c.tooltipBg, border: `1px solid ${c.tooltipBorder}`, borderRadius: '6px', overflow: 'hidden', fontSize: '0.7143rem', minWidth: 160, color: c.tooltipText }}>
      <Box sx={{ px: 1, py: 0.25, bgcolor: c.surfaceActive, fontWeight: 700 }}>{new Date(Number(label) * 1000).toLocaleString(locale)}</Box>
      <Box sx={{ px: 1, py: 0.5, display: 'flex', flexDirection: 'column', gap: 0.25 }}>
        {rows.map(e => (
          <Box key={`${e.dataKey ?? ''}`} sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
            <Box sx={{ width: 6, height: 6, borderRadius: '50%', bgcolor: e.color, flexShrink: 0 }} />
            <Box component="span" sx={{ flex: 1 }}>{e.name ?? ''}</Box>
            <Box component="span" sx={{ fontWeight: 700, ml: 1 }}>{fmt(Number(e.value))}</Box>
          </Box>
        ))}
      </Box>
    </Box>
  )
}

/**
 * Curves over the period on the overview's model: one line per series,
 * requests and limits as horizontal dashes, restarts and out-of-memory kills
 * as vertical marks, and the series named underneath.
 */
export function MetricsChart({ series, unit, period, thresholds = [], marks = [], height = 200, nameOf = n => n }: {
  series: Series[]
  unit: 'cpu' | 'memory'
  period: Period
  thresholds?: Threshold[]
  marks?: Mark[]
  height?: number
  nameOf?: (name: string) => string
}) {
  const theme = useTheme()
  const locale = useLocale()
  const c = widgetColors(theme.palette.mode === 'dark')
  const data = useMemo(() => rowsOf(series), [series])
  const fmt = formatOf(unit)
  const top = Math.max(0, ...thresholds.map(t => t.value))
  const fmtTime = (s: number) => {
    const d = new Date(s * 1000)
    return period === '7d'
      ? d.toLocaleDateString(locale, { day: '2-digit', month: '2-digit' })
      : d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  }
  const toneColor = { request: theme.palette.text.secondary, limit: theme.palette.error.main, restart: theme.palette.warning.main, oom: theme.palette.error.main }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }}>
      <Box sx={{ height, width: '100%' }}>
        <ChartContainer>
          <LineChart data={data} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" stroke={c.borderLight} />
            <XAxis dataKey="time" type="number" scale="time" domain={['dataMin', 'dataMax']} tickFormatter={fmtTime} tick={{ fontSize: '0.6429rem', fill: c.textMuted }} tickLine={false} axisLine={false} minTickGap={40} />
            <YAxis domain={[0, (max: number) => Math.max(max, top) * 1.05 || 1]} tickFormatter={fmt} width={64} tick={{ fontSize: '0.6429rem', fill: c.textMuted }} tickLine={false} axisLine={false} />
            <RTooltip content={<ChartTooltip unit={unit} />} wrapperStyle={{ backgroundColor: 'transparent', zIndex: 10 }} />
            {thresholds.map(t => (
              <ReferenceLine key={`${t.tone}-${t.label}`} y={t.value} stroke={toneColor[t.tone]} strokeDasharray={t.tone === 'request' ? '4 4' : '2 2'} ifOverflow="extendDomain" />
            ))}
            {marks.map(m => (
              <ReferenceLine key={`${m.tone}-${m.at}-${m.label}`} x={m.at} stroke={toneColor[m.tone]} strokeWidth={1.5} ifOverflow="hidden" />
            ))}
            {series.map((s, i) => (
              <Line key={s.name} type="monotone" dataKey={`s${i}`} name={nameOf(s.name)} stroke={nodeColor(i)} strokeWidth={1.5} dot={false} connectNulls isAnimationActive={false} />
            ))}
          </LineChart>
        </ChartContainer>
      </Box>
      {series.length > 0 && (
        <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', columnGap: 2, rowGap: 0.25 }}>
          {series.map((s, i) => (
            <Box key={s.name} sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
              <Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: nodeColor(i), flexShrink: 0 }} />
              <Typography variant="caption" noWrap title={nameOf(s.name)}>{nameOf(s.name)}</Typography>
            </Box>
          ))}
        </Box>
      )}
    </Box>
  )
}

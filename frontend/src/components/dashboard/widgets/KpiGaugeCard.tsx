'use client'

import React from 'react'
import type { ReactNode } from 'react'

import { Box, Typography, useTheme } from '@mui/material'

import { widgetColors } from './themeColors'
import CircularGauge from './CircularGauge'

interface KpiGaugeCardProps {
  /** Accent of the dial, the centre count and the main figure. */
  color: string
  /** What the dial fills with, also the count shown at its centre. */
  value: number
  /** The dial's full scale. */
  max: number
  /** The "/total" under the centre count. */
  total: number
  title: ReactNode
  figure: ReactNode
  caption: ReactNode
}

/**
 * The tile the count KPI widgets (clusters, VMs, LXC, PBS backups) share: a
 * dial with the count at its centre, then a title, the main figure and a
 * caption.
 */
export default function KpiGaugeCard({ color, value, max, total, title, figure, caption }: KpiGaugeCardProps) {
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'
  const c = widgetColors(isDark)

  return (
    <Box
      sx={{
        bgcolor: isDark ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.03)',
        border: '1px solid', borderColor: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)',
        borderRadius: 'var(--proxcenter-card-radius)', p: 1.5, height: '100%',
        display: 'flex', alignItems: 'center', gap: 1.5,
      }}
    >
      <CircularGauge value={value} max={max} color={color} trackColor={c.surfaceSubtle} size='4em'>
        <Box component='span' sx={{ fontWeight: 800, fontSize: '0.9em', color, lineHeight: 1 }}>{value}</Box>
        <Box component='span' sx={{ fontSize: '0.45em', opacity: 0.5, fontWeight: 700 }}>/{total}</Box>
      </CircularGauge>
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography sx={{ fontSize: '0.7143rem', opacity: 0.65, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5 }}>
          {title}
        </Typography>
        <Typography sx={{ fontSize: '1.2857rem', fontWeight: 800, color, lineHeight: 1.2, fontFamily: '"JetBrains Mono", monospace' }}>
          {figure}
        </Typography>
        <Typography sx={{ fontSize: '0.7143rem', opacity: 0.6 }}>
          {caption}
        </Typography>
      </Box>
    </Box>
  )
}

'use client'

import React, { useEffect, useState } from 'react'

import { Box, Typography } from '@mui/material'

import type { ChartTooltipProps } from '../types'
import CircularGauge from './CircularGauge'
import { widgetColors } from './themeColors'
import { formatTime } from './timeRangeUtils'
import { formatRate } from './widgetFormat'

// Pieces several dashboard widgets drew from their own identical copies: the
// CPU / RAM and IO / NET sparkline tooltips, the labelled percentage dial of
// the gauge cards, and the small animated ring of the Ceph and PBS cards.

export function CpuRamTooltip({ active, payload, isDark }: ChartTooltipProps) {
  if (!active || !payload?.length) return null
  const cpu = payload.find(p => p.dataKey === 'cpu')?.value
  const ram = payload.find(p => p.dataKey === 'ram')?.value
  const time = formatTime(payload)
  const c = widgetColors(isDark)

  return (
    <div style={{ background: c.tooltipBg, border: `1px solid ${c.tooltipBorder}`, borderRadius: 6, overflow: 'hidden', fontSize: '0.7143rem', minWidth: 80, color: c.tooltipText }}>
      <div style={{ background: '#f97316', color: '#fff', padding: '2px 8px', fontWeight: 700, fontSize: '0.6429rem', display: 'flex', alignItems: 'center', gap: 4 }}>
        <i className='ri-cpu-line' style={{ fontSize: '0.7143rem' }} /> CPU / RAM {time && <span style={{ fontWeight: 400, opacity: 0.8, marginLeft: 'auto' }}>{time}</span>}
      </div>
      <div style={{ padding: '4px 8px', display: 'flex', flexDirection: 'column', gap: 1 }}>
        {cpu != null && <div><span style={{ color: '#f97316', fontWeight: 700 }}>CPU</span> {cpu}%</div>}
        {ram != null && <div><span style={{ color: '#3b82f6', fontWeight: 700 }}>RAM</span> {ram}%</div>}
      </div>
    </div>
  )
}

export function IoNetTooltip({ active, payload, isDark }: ChartTooltipProps) {
  if (!active || !payload?.length) return null
  const netin = payload.find(p => p.dataKey === 'netin')?.value
  const netout = payload.find(p => p.dataKey === 'netout')?.value
  const iowait = payload.find(p => p.dataKey === 'iowait')?.value
  const time = formatTime(payload)
  const c = widgetColors(isDark)

  return (
    <div style={{ background: c.tooltipBg, border: `1px solid ${c.tooltipBorder}`, borderRadius: 6, overflow: 'hidden', fontSize: '0.7143rem', minWidth: 80, color: c.tooltipText }}>
      <div style={{ background: '#ab47bc', color: '#fff', padding: '2px 8px', fontWeight: 700, fontSize: '0.6429rem', display: 'flex', alignItems: 'center', gap: 4 }}>
        <i className='ri-exchange-line' style={{ fontSize: '0.7143rem' }} /> IO / NET {time && <span style={{ fontWeight: 400, opacity: 0.8, marginLeft: 'auto' }}>{time}</span>}
      </div>
      <div style={{ padding: '4px 8px', display: 'flex', flexDirection: 'column', gap: 1 }}>
        {netin != null && <div><span style={{ color: '#4caf50', fontWeight: 700 }}>Net In</span> {formatRate(netin)}</div>}
        {netout != null && <div><span style={{ color: '#f97316', fontWeight: 700 }}>Net Out</span> {formatRate(netout)}</div>}
        {iowait != null && <div><span style={{ color: '#ab47bc', fontWeight: 700 }}>IO Wait</span> {iowait}%</div>}
      </div>
    </div>
  )
}

interface LabeledGaugeProps {
  value: number
  label: string
  color: string
  isDark: boolean
}

export function LabeledGauge({ value, label, color, isDark }: LabeledGaugeProps) {
  const trackColor = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.08)'

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.25, flex: 1, minWidth: 0 }}>
      <CircularGauge value={value} color={color} trackColor={trackColor} size='4.6em'>
        <Box component='span' sx={{ fontWeight: 700, fontSize: '0.85em' }}>{value}%</Box>
      </CircularGauge>
      <Box
        component='span'
        sx={{ fontSize: '0.6429rem', opacity: 0.7, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5 }}
      >
        {label}
      </Box>
    </Box>
  )
}

interface RingGaugeProps {
  value: number
  label: string
  size?: number
  strokeWidth?: number
  color: string
  sublabel?: string
  isDark?: boolean
}

/** A fixed-size ring that fills from empty on mount, the percentage at its centre. */
export function RingGauge({ value, label, size = 56, strokeWidth = 4.5, color, sublabel, isDark = true }: RingGaugeProps) {
  const c = widgetColors(isDark)
  const radius = (size - strokeWidth) / 2
  const circumference = 2 * Math.PI * radius
  const [mounted, setMounted] = useState(false)
  const offset = mounted ? circumference - (value / 100) * circumference : circumference

  useEffect(() => {
    const t = setTimeout(() => setMounted(true), 50)

    return () => clearTimeout(t)
  }, [])

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.25 }}>
      <Box sx={{ position: 'relative', width: size, height: size }}>
        <svg aria-hidden="true" width={size} height={size} style={{ transform: 'rotate(-90deg)' }}>
          <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke={c.surfaceSubtle} strokeWidth={strokeWidth} />
          <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke={color} strokeWidth={strokeWidth}
            strokeDasharray={circumference} strokeDashoffset={offset} strokeLinecap="round"
            style={{ transition: 'stroke-dashoffset 0.8s cubic-bezier(0.4, 0, 0.2, 1)' }} />
        </svg>
        <Box sx={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <Typography sx={{ fontSize: '0.7143rem', fontWeight: 700, fontFamily: '"JetBrains Mono", monospace' }}>
            {value}%
          </Typography>
        </Box>
      </Box>
      <Typography sx={{ fontSize: '0.5714rem', opacity: 0.7, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5 }}>
        {label}
      </Typography>
      {sublabel && (
        <Typography sx={{ fontSize: '0.5714rem', opacity: 0.5, fontFamily: '"JetBrains Mono", monospace', mt: -0.25 }}>
          {sublabel}
        </Typography>
      )}
    </Box>
  )
}

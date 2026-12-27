'use client'

import type { ReactNode } from 'react'

import { Box, Card, CardContent, Typography } from '@mui/material'

import { MetricBar } from '@/components/VmsTable'
import type { Theme } from '@mui/material/styles'

import { formatDuration, machineOf, type VdiOverviewData } from '../types'

type Alert = VdiOverviewData['alerts'][number]

/** Whether an alert is about a desktop or an application server. */
export const alertAbout = (alert: Alert, pools: VdiOverviewData['pools']) => machineOf(pools.find(p => p.id === alert.poolId))
export const alertKey = (alert: Alert, pools: VdiOverviewData['pools']) =>
  `overview.alert.${alert.kind === 'desktop_error' && alertAbout(alert, pools) === 'server' ? 'server_error' : alert.kind}` as const

/** Nothing is broken yet. */
export const WARNING_ALERTS: Array<Alert['kind']> = ['portal_never_seen', 'server_trial_ending']

export const STATE_ORDER = ['ready', 'assigned', 'in_use', 'provisioning', 'deleting', 'error'] as const
export type DesktopState = (typeof STATE_ORDER)[number]

/** One theme color per desktop state, shared by the ring and the pool chips. */
export function stateColor(theme: Theme, state: DesktopState): string {
  switch (state) {
    case 'ready': return theme.palette.success.main
    case 'assigned': return theme.palette.info.main
    case 'in_use': return theme.palette.primary.main
    case 'provisioning': return theme.palette.warning.main
    case 'error': return theme.palette.error.main
    default: return theme.palette.text.disabled
  }
}

/** Props that make a table row open something: clickable, and reachable and activable with the keyboard. */
export function openRowProps(onOpen: (() => void) | undefined) {
  if (!onOpen) return {}
  return {
    role: 'button' as const,
    tabIndex: 0,
    onClick: onOpen,
    onKeyDown: (e: React.KeyboardEvent) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen() } },
    sx: { cursor: 'pointer' },
  }
}

export const pct = (n: number, d: number) => (d > 0 ? Math.min(100, (n / d) * 100) : 0)

/** Under a minute the exact seconds (« 12 s »), else minutes and hours. */
export function sessionDuration(t: (key: string, values?: Record<string, number>) => string, seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  return s < 60 ? t('overview.seconds', { count: s }) : formatDuration(s)
}

/** A titled card in the style of the Site Recovery and DRS panels. */
export function Panel({ title, action, children, testId }: { title: string; action?: ReactNode; children: ReactNode; testId?: string }) {
  return (
    <Card variant='outlined' sx={{ borderRadius: 2, height: '100%' }} data-testid={testId}>
      <CardContent sx={{ p: 2, '&:last-child': { pb: 2 }, height: '100%', display: 'flex', flexDirection: 'column', gap: 1.25 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <Typography variant='subtitle2' sx={{ fontWeight: 600 }}>{title}</Typography>
          {action}
        </div>
        {children}
      </CardContent>
    </Card>
  )
}

/** MetricBar with a percentage that stays readable on the grey track in the light theme. */
export function OverviewBar({ value }: { value: number }) {
  return (
    <Box sx={{ '& .MuiTypography-root': { color: 'text.primary', textShadow: 'none' } }}>
      <MetricBar value={value} />
    </Box>
  )
}

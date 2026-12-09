'use client'

import React, { useEffect, useMemo, useState } from 'react'

import { useTranslations } from 'next-intl'
import { Box, CircularProgress, Tooltip as MuiTooltip, Typography, useTheme } from '@mui/material'

import type { WidgetComponentProps } from '../types'
import { widgetColors } from './themeColors'
import { mapTimeRange } from './timeRangeUtils'
import { formatSize } from './widgetFormat'

/** One day of the PBS backup trends, summed over the servers. */
interface DayTotals {
  total: number
  vm: number
  ct: number
  host: number
  verified: number
  unverified: number
  size: number
}

interface TrendDay extends DayTotals {
  date: string
}

/** A day of the trends route, its counters possibly absent. */
type RawTrendDay = { date: string } & Partial<DayTotals>

interface CalendarDay extends DayTotals {
  date: string
  dayOfWeek: number
  dayNum: number
  month: string
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function getCalendarColor(total: number, verified: number, unverified: number, emptyColor: string) {
  if (total === 0) return emptyColor
  if (unverified > 0 && verified === 0) return '#f4433690'
  if (unverified > 0) return '#ff980090'
  
return total > 10 ? '#4caf50' : total > 5 ? '#4caf50c0' : '#4caf5080'
}

const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

// ─── Day Tooltip ─────────────────────────────────────────────────────────────
function DayTooltip({ day, isDark }: { day: CalendarDay; isDark: boolean }) {
  if (!day.date) return null
  const dateObj = new Date(day.date + 'T00:00:00')
  const formatted = dateObj.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
  const c = widgetColors(isDark)
  const labelColor = isDark ? 'rgba(255,255,255,0.6)' : 'rgba(0,0,0,0.5)'
  const separatorColor = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.08)'

  return (
    <div style={{ background: c.tooltipBg, border: `1px solid ${c.tooltipBorder}`, borderRadius: 6, overflow: 'hidden', fontSize: '0.7143rem', minWidth: 140, color: c.tooltipText }}>
      <div style={{ background: day.total > 0 ? '#3b82f6' : '#616161', color: '#fff', padding: '4px 10px', fontWeight: 700, fontSize: '0.7857rem' }}>
        {formatted}
      </div>
      <div style={{ padding: '6px 10px', display: 'flex', flexDirection: 'column', gap: 3 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
          <span style={{ color: labelColor }}>Total</span>
          <span style={{ fontWeight: 700, fontFamily: '"JetBrains Mono", monospace' }}>{day.total}</span>
        </div>
        {day.vm > 0 && <div style={{ display: 'flex', justifyContent: 'space-between' }}>
          <span style={{ color: labelColor }}>VM</span>
          <span style={{ fontFamily: '"JetBrains Mono", monospace' }}>{day.vm}</span>
        </div>}
        {day.ct > 0 && <div style={{ display: 'flex', justifyContent: 'space-between' }}>
          <span style={{ color: labelColor }}>CT</span>
          <span style={{ fontFamily: '"JetBrains Mono", monospace' }}>{day.ct}</span>
        </div>}
        {day.host > 0 && <div style={{ display: 'flex', justifyContent: 'space-between' }}>
          <span style={{ color: labelColor }}>Host</span>
          <span style={{ fontFamily: '"JetBrains Mono", monospace' }}>{day.host}</span>
        </div>}
        <div style={{ borderTop: `1px solid ${separatorColor}`, paddingTop: 4, marginTop: 2 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span style={{ color: '#4caf50' }}>Verified</span>
            <span style={{ fontFamily: '"JetBrains Mono", monospace' }}>{day.verified}</span>
          </div>
          {day.unverified > 0 && <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 2 }}>
            <span style={{ color: '#ff9800' }}>Unverified</span>
            <span style={{ fontFamily: '"JetBrains Mono", monospace' }}>{day.unverified}</span>
          </div>}
        </div>
        {day.size > 0 && <div style={{ display: 'flex', justifyContent: 'space-between', opacity: 0.5 }}>
          <span>Size</span>
          <span style={{ fontFamily: '"JetBrains Mono", monospace' }}>{formatSize(day.size)}</span>
        </div>}
      </div>
    </div>
  )
}

// ─── Main Widget ─────────────────────────────────────────────────────────────
function BackupCalendarWidget({ data, loading: dashboardLoading, timeRange }: WidgetComponentProps) {
  const t = useTranslations()
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'
  const c = widgetColors(isDark)
  const [trendData, setTrendData] = useState<Record<string, TrendDay> | null>(null)
  const [loadingTrends, setLoadingTrends] = useState(false)

  const pbsServers = data?.pbs?.serverDetails || []
  const serversKey = pbsServers.map(s => s.id).join(',')

  useEffect(() => {
    if (!pbsServers.length) return
    setLoadingTrends(true)
    const controller = new AbortController()
    let cancelled = false

    void Promise.all(
      pbsServers.map(async (server): Promise<RawTrendDay[] | null> => {
        try {
          const res = await fetch(`/api/v1/pbs/${encodeURIComponent(server.id)}/backups/trends?days=${mapTimeRange(timeRange).days}`, { cache: 'no-store', signal: controller.signal })

          if (!res.ok) return null
          const json = await res.json()

          
return json?.data?.daily || []
        } catch { return null }
      })
    ).then(results => {
      if (cancelled) return
      const merged: Record<string, TrendDay> = {}

      for (const daily of results) {
        if (!daily) continue

        for (const day of daily) {
          if (!merged[day.date]) merged[day.date] = { date: day.date, total: 0, vm: 0, ct: 0, host: 0, verified: 0, unverified: 0, size: 0 }
          merged[day.date].total += day.total || 0
          merged[day.date].vm += day.vm || 0
          merged[day.date].ct += day.ct || 0
          merged[day.date].host += day.host || 0
          merged[day.date].verified += day.verified || 0
          merged[day.date].unverified += day.unverified || 0
          merged[day.date].size += day.size || 0
        }
      }

      setTrendData(merged)
      setLoadingTrends(false)
    })

    return () => { cancelled = true; controller.abort() }
  }, [serversKey, timeRange]) // eslint-disable-line react-hooks/exhaustive-deps

  // Build calendar grid organized by weeks (rows) x days (cols)
  const { weeks, stats } = useMemo(() => {
    if (!trendData) return { weeks: [], stats: null }

    const days: CalendarDay[] = []
    const now = new Date()
    const numDays = mapTimeRange(timeRange).days

    for (let i = numDays - 1; i >= 0; i--) {
      const d = new Date(now)

      d.setDate(d.getDate() - i)
      const dateStr = d.toISOString().slice(0, 10)
      const dayOfWeek = (d.getDay() + 6) % 7 // 0=Mon, 6=Sun

      // A merged day also carries its own `date`, the same string as dateStr.
      const totals: DayTotals = trendData[dateStr] || { total: 0, vm: 0, ct: 0, host: 0, verified: 0, unverified: 0, size: 0 }

      days.push({
        date: dateStr,
        dayOfWeek,
        dayNum: d.getDate(),
        month: d.toLocaleDateString(undefined, { month: 'short' }),
        ...totals,
      })
    }

    // Organize into weeks
    const weeksArr: Array<Array<CalendarDay | null>> = []
    let currentWeek: Array<CalendarDay | null> = new Array(7).fill(null)

    for (const day of days) {
      currentWeek[day.dayOfWeek] = day

      if (day.dayOfWeek === 6) {
        weeksArr.push(currentWeek)
        currentWeek = new Array(7).fill(null)
      }
    }


    // Push remaining partial week
    if (currentWeek.some(d => d !== null)) weeksArr.push(currentWeek)

    const total = days.reduce((s, d) => s + d.total, 0)
    const verified = days.reduce((s, d) => s + d.verified, 0)
    const zeroDays = days.filter(d => d.total === 0).length
    const totalSize = days.reduce((s, d) => s + d.size, 0)

    return { weeks: weeksArr, stats: { total, verified, zeroDays, totalSize } }
  }, [trendData, timeRange])

  const darkCard = {
    bgcolor: isDark ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.03)',
    border: '1px solid', borderColor: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)',
    borderRadius: 'var(--proxcenter-card-radius)', p: 1.5,
    transition: 'border-color 0.2s, box-shadow 0.2s',
    '&:hover': { borderColor: isDark ? 'rgba(255,255,255,0.15)' : 'rgba(0,0,0,0.12)', boxShadow: isDark ? '0 2px 8px rgba(0,0,0,0.3)' : '0 2px 8px rgba(0,0,0,0.08)' },
  }

  if (!data || dashboardLoading || loadingTrends || !weeks.length) {
    return (
      <Box sx={{ height: '100%', ...darkCard, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        {pbsServers.length === 0 ? (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, opacity: 0.65 }}>
            <i className='ri-calendar-check-line' style={{ fontSize: '1.7143rem' }} />
            <Typography sx={{ fontSize: '0.7857rem' }}>{t('common.noData')}</Typography>
          </Box>
        ) : <CircularProgress size={24} />}
      </Box>
    )
  }

  return (
    <Box sx={{ height: '100%', ...darkCard, display: 'flex', flexDirection: 'column', gap: 1 }}>
      {/* Header */}
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <Box sx={{ display: 'flex', gap: 1.5, alignItems: 'center' }}>
          {stats && (
            <>
              <Typography sx={{ fontSize: '0.7143rem', opacity: 0.6 }}>{mapTimeRange(timeRange).days}d</Typography>
              <Typography sx={{ fontSize: '0.7143rem', opacity: 0.6 }}>
                <span style={{ fontWeight: 700, fontFamily: '"JetBrains Mono", monospace' }}>{stats.total}</span> backups
              </Typography>
              <Typography sx={{ fontSize: '0.7143rem', color: '#4caf50' }}>
                <span style={{ fontWeight: 700, fontFamily: '"JetBrains Mono", monospace' }}>{stats.verified}</span> verified
              </Typography>
              {stats.zeroDays > 0 && (
                <Typography sx={{ fontSize: '0.7143rem', color: '#ff9800' }}>{stats.zeroDays}d empty</Typography>
              )}
              {stats.totalSize > 0 && (
                <Typography sx={{ fontSize: '0.7143rem', opacity: 0.5 }}>{formatSize(stats.totalSize)}</Typography>
              )}
            </>
          )}
        </Box>
      </Box>

      {/* Calendar grid */}
      <Box sx={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 0.5 }}>
        {/* Day name headers */}
        <Box sx={{ display: 'flex', gap: '4px', pl: '32px' }}>
          {DAY_NAMES.map(d => (
            <Box key={d} sx={{ flex: 1, textAlign: 'center' }}>
              <Typography sx={{ fontSize: '0.6429rem', opacity: 0.4, fontWeight: 600 }}>{d}</Typography>
            </Box>
          ))}
        </Box>

        {/* Weeks */}
        {weeks.map((week, wIdx) => (
          <Box key={wIdx} sx={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
            {/* Week label */}
            <Box sx={{ width: 28, flexShrink: 0, textAlign: 'right', pr: 0.5 }}>
              {week.find(d => d && (d.dayNum <= 7 || wIdx === 0)) && (
                <Typography sx={{ fontSize: '0.5714rem', opacity: 0.4 }}>
                  {week.find(d => d)?.month}
                </Typography>
              )}
            </Box>

            {/* Day cells */}
            {week.map((day, dIdx) => {
              if (!day) {
                return <Box key={dIdx} sx={{ flex: 1, aspectRatio: '1', borderRadius: 1 }} />
              }

              const bgColor = getCalendarColor(day.total, day.verified, day.unverified, c.surfaceEmpty)

              return (
                <MuiTooltip key={dIdx} title={<DayTooltip day={day} isDark={isDark} />} arrow placement="top"
                  slotProps={{ tooltip: { sx: { bgcolor: 'transparent', p: 0, maxWidth: 'none' } }, arrow: { sx: { color: c.tooltipBg } } }}
                >
                  <Box sx={{
                    flex: 1, aspectRatio: '1', borderRadius: 1,
                    bgcolor: bgColor, cursor: 'default',
                    display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
                    transition: 'transform 0.1s',
                    minHeight: 18, maxHeight: 36,
                    '&:hover': { transform: 'scale(1.1)', zIndex: 10, outline: '1px solid rgba(255,255,255,0.4)' },
                  }}>
                    <Typography sx={{ fontSize: '0.5714rem', opacity: 0.5, lineHeight: 1 }}>{day.dayNum}</Typography>
                    {day.total > 0 && (
                      <Typography sx={{ fontSize: '0.7143rem', fontWeight: 700, color: 'rgba(255,255,255,0.9)', fontFamily: '"JetBrains Mono", monospace', lineHeight: 1 }}>
                        {day.total}
                      </Typography>
                    )}
                  </Box>
                </MuiTooltip>
              )
            })}
          </Box>
        ))}
      </Box>

      {/* Legend */}
      <Box sx={{ display: 'flex', gap: 1.5, alignItems: 'center' }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.4 }}>
          <Box sx={{ width: 10, height: 10, borderRadius: 0.5, bgcolor: c.surfaceEmpty, border: '1px solid', borderColor: c.borderEmpty }} />
          <Typography sx={{ fontSize: '0.5714rem', opacity: 0.5 }}>0</Typography>
        </Box>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.4 }}>
          <Box sx={{ width: 10, height: 10, borderRadius: 0.5, bgcolor: '#4caf5080' }} />
          <Typography sx={{ fontSize: '0.5714rem', opacity: 0.5 }}>1-5</Typography>
        </Box>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.4 }}>
          <Box sx={{ width: 10, height: 10, borderRadius: 0.5, bgcolor: '#4caf50c0' }} />
          <Typography sx={{ fontSize: '0.5714rem', opacity: 0.5 }}>6-10</Typography>
        </Box>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.4 }}>
          <Box sx={{ width: 10, height: 10, borderRadius: 0.5, bgcolor: '#4caf50' }} />
          <Typography sx={{ fontSize: '0.5714rem', opacity: 0.5 }}>10+</Typography>
        </Box>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.4 }}>
          <Box sx={{ width: 10, height: 10, borderRadius: 0.5, bgcolor: '#ff980090' }} />
          <Typography sx={{ fontSize: '0.5714rem', opacity: 0.5 }}>Unverified</Typography>
        </Box>
      </Box>
    </Box>
  )
}

export default React.memo(BackupCalendarWidget)

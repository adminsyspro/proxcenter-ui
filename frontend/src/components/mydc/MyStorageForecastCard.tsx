'use client'

import { useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import { Box, LinearProgress, Paper, Skeleton, Stack, Typography } from '@mui/material'

import { historyQuery } from '@/components/vdc/VdcUsageHistoryChart'

import MyCardHeader from './MyCardHeader'
import { forecastStorage, fmtVolume, type StorageForecast } from './myVmsInsights'

interface Props {
  vdcId: string
  /** The vDC storage quota, null when unlimited. */
  quotaMb: number | null | undefined
  /** The usage the quota card shows, for the bar before the history answers. */
  usedMb: number
}

const MB = 1024 * 1024

/**
 * When the storage quota will be full at the pace of the last 30 days, from
 * the usage history ProxCenter samples (no Proxmox request).
 */
export default function MyStorageForecastCard({ vdcId, quotaMb, usedMb }: Props) {
  const t = useTranslations('myVdc.insights')
  const locale = useLocale()
  const [points, setPoints] = useState<Array<{ t: number; mb: number }> | null>(null)
  const [now] = useState(() => Date.now())

  useEffect(() => {
    let cancelled = false

    fetch(`/api/v1/vdcs/${encodeURIComponent(vdcId)}/usage/history?${historyQuery('30d', now)}`, { cache: 'no-store' })
      .then(res => (res.ok ? res.json() : null))
      .then(json => {
        if (cancelled) return
        const periods: any[] = Array.isArray(json?.data?.periods) ? json.data.periods : []

        setPoints(periods
          .map(p => ({ t: new Date(p.periodStart).getTime(), mb: Number(p?.counters?.usedStorageMb?.last) }))
          .filter(p => Number.isFinite(p.t) && Number.isFinite(p.mb)))
      })
      .catch(() => {
        if (!cancelled) setPoints([])
      })

    return () => {
      cancelled = true
    }
  }, [vdcId, now])

  const forecast: StorageForecast | null = useMemo(
    () => (points == null ? null : forecastStorage(points.length ? points : [{ t: now, mb: usedMb }], quotaMb, now)),
    [points, quotaMb, usedMb, now],
  )

  const gb = (mb: number) => fmtVolume(mb * MB)
  const dateFmt = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: 'long' }), [locale])
  const current = forecast?.currentMb ?? usedMb
  const pct = quotaMb && quotaMb > 0 ? Math.min(100, Math.round((current / quotaMb) * 100)) : null

  let headline = ''
  let detail = ''
  let tone: 'error' | 'warning' | 'text.primary' = 'text.primary'

  if (forecast) {
    switch (forecast.kind) {
      case 'unlimited':
        headline = t('forecast.unlimited')
        break
      case 'insufficient':
        headline = t('forecast.insufficient')
        break
      case 'over':
        headline = t('forecast.over')
        tone = 'error'
        break
      case 'stable':
        headline = t('forecast.stable')
        detail = t('forecast.trend', { value: `${forecast.perDayMb >= 0 ? '+' : '-'}${gb(Math.abs(forecast.perDayMb))}` })
        break
      case 'full':
        headline = t('forecast.full', { date: dateFmt.format(new Date(forecast.at)), days: forecast.days })
        detail = t('forecast.trend', { value: `+${gb(forecast.perDayMb)}` })
        if (forecast.days <= 30) tone = 'error'
        else if (forecast.days <= 90) tone = 'warning'
        break
    }
  }

  return (
    <Paper variant="outlined" sx={{ p: 2 }} data-testid="vdc-storage-forecast">
      <MyCardHeader icon="ri-hourglass-2-line" title={t('forecastTitle')} />
      {forecast == null ? (
        <Skeleton variant="rectangular" height={48} sx={{ borderRadius: 1 }} />
      ) : (
        <Stack spacing={1}>
          <Typography variant="h6" sx={{ fontWeight: 700, color: tone === 'text.primary' ? 'text.primary' : `${tone}.main` }}>
            {headline}
          </Typography>
          {pct != null && (
            <Stack direction="row" sx={{ alignItems: 'center' }} spacing={1.5}>
              <Box sx={{ flex: 1 }}>
                <LinearProgress
                  variant="determinate"
                  value={pct}
                  color={pct >= 90 ? 'error' : 'primary'}
                  sx={{ height: 6, borderRadius: 1 }}
                />
              </Box>
              <Typography variant="caption" sx={{ color: 'text.secondary', whiteSpace: 'nowrap' }}>
                {t('forecast.usage', { used: gb(current), quota: gb(quotaMb!), pct })}
              </Typography>
            </Stack>
          )}
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>
            {[detail, t('forecast.basis')].filter(Boolean).join(' · ')}
          </Typography>
        </Stack>
      )}
    </Paper>
  )
}

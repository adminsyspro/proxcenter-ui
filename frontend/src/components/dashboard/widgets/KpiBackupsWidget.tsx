'use client'

import React from 'react'

import { useTranslations } from 'next-intl'

import type { DashboardPbs, WidgetComponentProps } from '../types'
import KpiGaugeCard from './KpiGaugeCard'

function KpiBackupsWidget({ data }: WidgetComponentProps) {
  const t = useTranslations()
  const pbs: Partial<DashboardPbs> = data?.pbs || {}
  const total = pbs.backups24h?.total || 0
  const ok = pbs.backups24h?.ok || 0
  const failed = pbs.backups24h?.error ?? 0
  const hasError = failed > 0
  const hasServers = (pbs.servers ?? 0) > 0

  const color = hasError ? '#ff9800' : hasServers ? '#4caf50' : '#9e9e9e'

  return (
    <KpiGaugeCard
      color={color}
      value={ok}
      max={total || (hasServers ? 1 : 0)}
      total={total}
      title={<>{t('dashboard.widgets.backups')} PBS (24h)</>}
      figure={total > 0 ? `${ok} / ${total}` : '—'}
      caption={hasError ? `${failed} ${t('jobs.failed').toLowerCase()}` : hasServers ? `${pbs.servers} PBS` : t('common.noData')}
    />
  )
}

export default React.memo(KpiBackupsWidget)

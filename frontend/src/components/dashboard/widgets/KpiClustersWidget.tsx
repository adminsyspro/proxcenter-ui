'use client'

import React from 'react'

import { useTranslations } from 'next-intl'

import type { DashboardSummary, WidgetComponentProps } from '../types'
import KpiGaugeCard from './KpiGaugeCard'

function KpiClustersWidget({ data }: WidgetComponentProps) {
  const t = useTranslations()
  const summary: Partial<DashboardSummary> = data?.summary || {}
  const hasOffline = (summary.nodesOffline ?? 0) > 0
  const color = hasOffline ? '#f44336' : '#4caf50'

  return (
    <KpiGaugeCard
      color={color}
      value={summary.nodesOnline || summary.nodes || 0}
      max={summary.nodes || 0}
      total={summary.nodes || 0}
      title={<>{t('inventory.clusters')} / {t('dashboard.widgets.nodes')}</>}
      figure={<>{summary.clusters || 0} / {summary.nodes || 0}</>}
      caption={hasOffline ? `${summary.nodesOffline} ${t('common.offline').toLowerCase()}` : t('common.online')}
    />
  )
}

export default React.memo(KpiClustersWidget)

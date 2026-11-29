'use client'

import React from 'react'

import { useTranslations } from 'next-intl'
import { useTheme } from '@mui/material'

import type { DashboardSummary, WidgetComponentProps } from '../types'
import KpiGaugeCard from './KpiGaugeCard'

function KpiVmsWidget({ data }: WidgetComponentProps) {
  const t = useTranslations()
  const theme = useTheme()
  const primaryColor = theme.palette.primary.main
  const summary: Partial<DashboardSummary> = data?.summary || {}

  return (
    <KpiGaugeCard
      color={primaryColor}
      value={summary.vmsRunning || 0}
      max={summary.vmsTotal || 0}
      total={summary.vmsTotal || 0}
      title={t('dashboard.widgets.vms')}
      figure={<>{summary.vmsRunning || 0} / {summary.vmsTotal || 0}</>}
      caption={<>CPU {summary.cpuPct || 0}% &bull; RAM {summary.ramPct || 0}%</>}
    />
  )
}

export default React.memo(KpiVmsWidget)

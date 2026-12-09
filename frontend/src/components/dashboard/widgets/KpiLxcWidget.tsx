'use client'

import React from 'react'

import { useTranslations } from 'next-intl'
import { useTheme } from '@mui/material'

import type { DashboardSummary, WidgetComponentProps } from '../types'
import KpiGaugeCard from './KpiGaugeCard'

function KpiLxcWidget({ data }: WidgetComponentProps) {
  const t = useTranslations()
  const theme = useTheme()
  const secondaryColor = theme.palette.secondary.main
  const summary: Partial<DashboardSummary> = data?.summary || {}

  return (
    <KpiGaugeCard
      color={secondaryColor}
      value={summary.lxcRunning || 0}
      max={summary.lxcTotal || 0}
      total={summary.lxcTotal || 0}
      title='LXC'
      figure={<>{summary.lxcRunning || 0} / {summary.lxcTotal || 0}</>}
      caption={<>{t('common.active').toLowerCase()} / {t('common.total').toLowerCase()}</>}
    />
  )
}

export default React.memo(KpiLxcWidget)

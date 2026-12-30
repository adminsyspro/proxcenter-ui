'use client'

import { useTranslations } from 'next-intl'
import { ToggleButton, ToggleButtonGroup, Tooltip } from '@mui/material'

import { useCatalogueView, type CatalogueView } from './useCatalogueView'

const VIEWS = [['list', 'ri-layout-left-line'], ['table', 'ri-table-line']] as const

/** A list with the sheet of one entry beside it, or a table. */
export default function ViewSwitch() {
  const t = useTranslations('templates.view')
  const { view, choose } = useCatalogueView()

  return (
    <ToggleButtonGroup exclusive size='small' aria-label={t('label')} value={view} onChange={(_e, v: CatalogueView | null) => { if (v) choose(v) }}>
      {VIEWS.map(([id, icon]) => (
        <ToggleButton key={id} value={id} aria-label={t(id)} sx={{ height: 30, px: 2.5 }}>
          <Tooltip title={t(id)}><i className={icon} style={{ fontSize: 16 }} /></Tooltip>
        </ToggleButton>
      ))}
    </ToggleButtonGroup>
  )
}

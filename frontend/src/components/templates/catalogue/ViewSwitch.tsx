'use client'

import { useTranslations } from 'next-intl'
import { ToggleButton, ToggleButtonGroup, Tooltip } from '@mui/material'

import { useCatalogueView, type CatalogueName, type CatalogueView } from './useCatalogueView'

const ICONS: Record<CatalogueView, string> = { cards: 'ri-layout-grid-line', list: 'ri-layout-left-line', table: 'ri-table-line' }

/** Cards where the catalogue has some, a list with the sheet of one entry beside it, or a table. */
export default function ViewSwitch({ catalogue }: { catalogue: CatalogueName }) {
  const t = useTranslations('templates.view')
  const { view, views, choose } = useCatalogueView(catalogue)

  return (
    <ToggleButtonGroup exclusive size='small' aria-label={t('label')} value={view} onChange={(_e, v: CatalogueView | null) => { if (v) choose(v) }}>
      {views.map(id => (
        <ToggleButton key={id} value={id} aria-label={t(id)} sx={{ height: 30, px: 2.5 }}>
          <Tooltip title={t(id)}><i className={ICONS[id]} style={{ fontSize: 16 }} /></Tooltip>
        </ToggleButton>
      ))}
    </ToggleButtonGroup>
  )
}

'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import {
  Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, InputAdornment, TextField, ToggleButton, ToggleButtonGroup, Tooltip, Typography, useMediaQuery,
} from '@mui/material'

import EmptyState from '@/components/EmptyState'
import { TableSkeleton } from '@/components/skeletons'
import type { CloudImage } from '@/lib/templates/cloudImages'

import Catalogue from './catalogue/Catalogue'
import TabActions from './catalogue/TabActions'
import ViewSwitch from './catalogue/ViewSwitch'
import CustomImageDialog from './CustomImageDialog'
import ImageDetail from './ImageDetail'
import ImageTable from './ImageTable'
import { useImageCatalog, type CatalogImage, type FormatFilter } from './useImageCatalog'
import VendorLogo from './VendorLogo'

/** Below, the row of the tabs has no room for the words of every button. */
const TIGHT = '(max-width:1199.95px)'

/** The images a VM is deployed from: those of the catalogue, and those that were added. */
export default function ImageCatalogTab({ onDeploy }: { onDeploy?: (image: CloudImage) => void }) {
  const t = useTranslations()
  const tight = useMediaQuery(TIGHT)
  const catalog = useImageCatalog()
  const { meta, groups, statusText, canRefresh, refreshing } = catalog
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editImage, setEditImage] = useState<any>(null)
  const [toDelete, setToDelete] = useState<{ image: CatalogImage; open: boolean } | null>(null)

  const handleDialogClose = (saved?: boolean) => {
    setDialogOpen(false)
    setEditImage(null)
    if (saved) catalog.reload()
  }

  // The form starts from the whole stored image, which the catalogue does not have.
  const handleEdit = async (image: CatalogImage) => {
    const stored = await catalog.customImage(image).catch(() => null)
    if (!stored) return
    setEditImage(stored)
    setDialogOpen(true)
  }

  // Keyed on lastResult, not on the source: once a valid remote catalog is
  // stored it keeps being served after a failure, so source stays 'remote' and
  // the only persistent sign of trouble would otherwise never appear. The
  // wording follows: falling back to the embedded catalog and serving a stale
  // remote one are two different situations. lastError is null for a tenant.
  const warning = meta?.lastResult === 'error'
    ? t(meta.source === 'embedded' ? 'templates.catalog.embeddedFallback' : 'templates.catalog.refreshStale', { error: meta.lastError ?? '' })
    : null
  const checkUpdates = t('templates.catalog.checkUpdates')
  const refreshIcon = <i className='ri-refresh-line' />

  const actions = (
    <TabActions>
      {warning && (
        <Tooltip title={warning}>
          <Box component='i' className='ri-alert-line' role='img' aria-label={warning} sx={{ fontSize: 18, color: 'warning.main', display: 'inline-flex' }} />
        </Tooltip>
      )}
      <ViewSwitch />
      {canRefresh && (
        // describeChild keeps the button's accessible name on its label;
        // the span lets the tooltip open while the button is disabled.
        <Tooltip title={statusText} describeChild>
          <span>
            {tight
              ? <IconButton size='small' aria-label={checkUpdates} disabled={refreshing} onClick={catalog.refresh}>{refreshIcon}</IconButton>
              : <Button variant='outlined' size='small' disabled={refreshing} startIcon={refreshIcon} onClick={catalog.refresh}>{checkUpdates}</Button>}
          </span>
        </Tooltip>
      )}
      <Button variant='contained' size='small' startIcon={<i className='ri-add-line' />} onClick={() => { setEditImage(null); setDialogOpen(true) }}>
        {t('templates.catalog.addCustom')}
      </Button>
    </TabActions>
  )

  if (catalog.loading) return <>{actions}<Box sx={{ p: 2 }}><TableSkeleton rows={6} columns={4} /></Box></>

  return (
    <>
      {actions}
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap', px: 2, py: 1.5, borderBottom: 1, borderColor: 'divider' }}>
        <TextField
          size='small'
          placeholder={t('templates.catalog.search')}
          value={catalog.search}
          onChange={e => catalog.setSearch(e.target.value)}
          slotProps={{
            htmlInput: { 'aria-label': t('templates.catalog.search') },
            input: { startAdornment: <InputAdornment position='start'><i className='ri-search-line' style={{ fontSize: 18, opacity: 0.5 }} /></InputAdornment> },
          }}
          sx={{ width: 260 }}
        />
        <ToggleButtonGroup size='small' value={catalog.formatFilter} exclusive aria-label={t('templates.catalog.typeLabel')} onChange={(_, v: FormatFilter | null) => { if (v) catalog.setFormatFilter(v) }}>
          <ToggleButton value='all'><Typography variant='caption'>{t('common.all')}</Typography></ToggleButton>
          <ToggleButton value='cloud'><Typography variant='caption'>{t('templates.catalog.formatCloudChip')}</Typography></ToggleButton>
          <ToggleButton value='iso'><Typography variant='caption'>{t('templates.catalog.formatIsoChip')}</Typography></ToggleButton>
        </ToggleButtonGroup>
        {/* Who has no refresh button has no tooltip to carry it. */}
        {meta && !canRefresh && <Typography variant='caption' sx={{ color: 'text.secondary', ml: 'auto' }}>{statusText}</Typography>}
      </Box>

      {groups.length === 0 ? (
        <EmptyState icon='ri-cloud-line' title={t('templates.catalog.noImages')} description={t('templates.catalog.noImagesDesc')} size='medium' />
      ) : (
        <Catalogue
          label={t('templates.tabs.catalog')}
          items={groups}
          keyOf={g => g.key}
          entryOf={g => ({
            logo: <VendorLogo vendor={g.versions[0].vendor} size={24} />,
            title: g.title,
            subtitle: g.isCustom ? t('templates.catalog.addedImage') : g.versions.map(v => v.version).join(', '),
          })}
          sheet={g => <ImageDetail group={g} onDeploy={onDeploy} onEdit={handleEdit} onDelete={image => setToDelete({ image, open: true })} />}
          table={open => <ImageTable groups={groups} onOpen={open} onDeploy={onDeploy} />}
        />
      )}

      <CustomImageDialog open={dialogOpen} onClose={handleDialogClose} editData={editImage} />

      {/* The image stays while the dialog fades out. */}
      <Dialog open={!!toDelete?.open} onClose={() => setToDelete(d => d && { ...d, open: false })} maxWidth='xs' fullWidth>
        <DialogTitle>{t('templates.catalog.deleteTitle', { name: toDelete?.image.name ?? '' })}</DialogTitle>
        <DialogContent sx={{ pt: '20px !important' }}><Typography variant='body2'>{t('templates.catalog.deleteConfirm')}</Typography></DialogContent>
        <DialogActions>
          <Button onClick={() => setToDelete(d => d && { ...d, open: false })}>{t('common.cancel')}</Button>
          <Button color='error' variant='contained' onClick={() => { if (toDelete) void catalog.remove(toDelete.image); setToDelete(d => d && { ...d, open: false }) }}>{t('common.delete')}</Button>
        </DialogActions>
      </Dialog>
    </>
  )
}

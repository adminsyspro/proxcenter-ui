'use client'

import { useLocale, useTranslations } from 'next-intl'
import { Box, Button, Link, Tooltip } from '@mui/material'

import type { CloudImage } from '@/lib/templates/cloudImages'

import { isIsoImage, type CatalogImage } from './useImageCatalog'

/** Boot media are told apart at a glance: they are installed by hand. */
export function ImageType({ image }: { image: CatalogImage }) {
  const t = useTranslations('templates.catalog')
  const iso = isIsoImage(image)

  return (
    <Box component='span' sx={{ display: 'inline-flex', alignItems: 'center', gap: 1, maxWidth: '100%' }}>
      <i className={iso ? 'ri-disc-line' : 'ri-cloud-line'} style={{ fontSize: 16, flexShrink: 0, opacity: 0.8 }} />
      <Box component='span' sx={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{t(iso ? 'formatIsoChip' : 'formatCloudChip')}</Box>
    </Box>
  )
}

/** The address of the file, or its volume. */
export function ImageSource({ image }: { image: CatalogImage }) {
  if (image.sourceType === 'volume' || !image.downloadUrl) return <span title={image.volumeId ?? undefined}>{image.volumeId || '-'}</span>
  let host = image.downloadUrl
  try { host = new URL(image.downloadUrl).hostname } catch { /* shown as it is */ }

  return <Link href={image.downloadUrl} target='_blank' rel='noopener noreferrer' title={image.downloadUrl} color='inherit' underline='hover' onClick={e => e.stopPropagation()}>{host}</Link>
}

/** When the file behind the address was made, probed from the mirror once a day; nothing where the probe came back empty. */
export function ImageDate({ image }: { image: CatalogImage }) {
  const t = useTranslations('templates.catalog')
  const locale = useLocale()
  if (!image.buildDate) return <>-</>
  const d = new Date(image.buildDate)
  const date = Number.isNaN(d.getTime()) ? image.buildDate : d.toLocaleDateString(locale)

  return <Tooltip title={t('imageBuilt', { date })}><span>{date}</span></Tooltip>
}

export function DeployButton({ image, onDeploy, main }: { image: CatalogImage; onDeploy: (image: CloudImage) => void; main?: boolean }) {
  const t = useTranslations('templates.catalog')

  return (
    <Tooltip title={t('deployTooltip')} describeChild>
      <Button
        size='small' variant={main ? 'contained' : 'outlined'} startIcon={main && <i className='ri-rocket-2-line' />}
        aria-label={main ? undefined : t('deployNamed', { name: image.name })}
        onClick={e => { e.stopPropagation(); onDeploy(image) }}
      >
        {t('deploy')}
      </Button>
    </Tooltip>
  )
}

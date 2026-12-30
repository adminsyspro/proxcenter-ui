'use client'

import { useTranslations } from 'next-intl'
import { Button, Table, TableBody, TableCell, TableHead, TableRow } from '@mui/material'

import { ROWS_SX } from '@/components/vdi/OneLine'
import type { CloudImage } from '@/lib/templates/cloudImages'

import { Facts, SheetHead, SheetSection } from './catalogue/Sheet'
import { useSpecs } from './catalogue/useSpecs'
import { DeployButton, ImageDate, ImageSource } from './imageCells'
import { isIsoImage, type CatalogImage, type ImageGroup } from './useImageCatalog'
import VendorLogo from './VendorLogo'

interface Props {
  group: ImageGroup
  /** Absent for who cannot create a VM. */
  onDeploy?: (image: CloudImage) => void
  onEdit: (image: CatalogImage) => void
  onDelete: (image: CatalogImage) => void
}

/** The sheet of a distribution, with its versions, or of an image that was added. */
export default function ImageDetail({ group, onDeploy, onEdit, onDelete }: Props) {
  const t = useTranslations()
  const specs = useSpecs()
  const { versions, isCustom, canMutate, visibility } = group
  const image = versions[0]
  const iso = isIsoImage(image)

  return (
    <>
      <SheetHead
        logo={<VendorLogo vendor={image.vendor} size={38} />} title={group.title}
        subtitle={isCustom ? t('templates.catalog.addedImage') : t('templates.catalog.versionCount', { count: versions.length })}
        actions={(
          <>
            {canMutate && <Button size='small' variant='outlined' color='error' startIcon={<i className='ri-delete-bin-line' />} onClick={() => onDelete(image)}>{t('common.delete')}</Button>}
            {canMutate && <Button size='small' variant='outlined' startIcon={<i className='ri-edit-line' />} onClick={() => onEdit(image)}>{t('common.edit')}</Button>}
            {onDeploy && <DeployButton main image={image} onDeploy={onDeploy} />}
          </>
        )}
      />
      <Facts facts={[
        { label: t('templates.catalog.typeLabel'), icon: iso ? 'ri-disc-line' : 'ri-cloud-line', value: t(iso ? 'templates.catalog.formatIsoChip' : 'templates.catalog.formatCloudChip'), wide: iso },
        { label: t('templates.catalog.archLabel'), icon: 'ri-instance-line', value: image.arch },
        { label: t('templates.catalog.formatLabel'), icon: 'ri-file-line', value: image.format },
        { label: specs.cpuLabel, icon: 'ri-cpu-line', value: specs.cpu(image.recommendedCores) },
        { label: specs.memoryLabel, icon: 'ri-ram-line', value: specs.megabytes(image.recommendedMemory) },
        { label: t('templates.catalog.diskLabel'), icon: 'ri-hard-drive-3-line', value: specs.disk(image.defaultDiskSize) },
        { label: t('templates.catalog.ostypeLabel'), icon: 'ri-terminal-box-line', value: image.ostype },
        !!visibility && { label: t('templates.catalog.visibilityLabel'), icon: 'ri-eye-line', wide: true, value: <span data-testid='catalog-visibility-badge'>{visibility.label}</span> },
        { label: t('templates.catalog.sourceLabel'), icon: 'ri-external-link-line', wide: true, value: <ImageSource image={image} /> },
      ]} />
      {!isCustom && (
        <SheetSection title={t('templates.catalog.versionsTitle')}>
          <Table size='small' sx={{ ...ROWS_SX, minWidth: 520 }}>
            <TableHead>
              <TableRow>
                <TableCell sx={{ width: '24%' }}>{t('templates.catalog.versionLabel')}</TableCell>
                <TableCell>{t('common.name')}</TableCell>
                <TableCell sx={{ width: '19%' }}>{t('common.date')}</TableCell>
                {onDeploy && <TableCell sx={{ width: 130 }} />}
              </TableRow>
            </TableHead>
            <TableBody>
              {versions.map(v => (
                <TableRow key={v.slug} data-testid={`image-version-${v.slug}`}>
                  <TableCell sx={{ fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {/* The point release of a series that has some. */}
                    {v.release && v.release !== v.version ? `${v.version} (${v.release})` : v.version}
                  </TableCell>
                  <TableCell title={v.name} sx={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{v.name}</TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}><ImageDate image={v} /></TableCell>
                  {onDeploy && <TableCell align='right'><DeployButton image={v} onDeploy={onDeploy} /></TableCell>}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </SheetSection>
      )}
    </>
  )
}

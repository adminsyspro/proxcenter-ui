'use client'

import { useTranslations } from 'next-intl'
import { Box, Link, Table, TableBody, TableCell, TableHead, TableRow, Tooltip } from '@mui/material'

import { ROWS_SX } from '@/components/vdi/OneLine'
import type { CloudImage } from '@/lib/templates/cloudImages'

import { useSpecs } from './catalogue/useSpecs'
import { DeployButton, ImageDate, ImageSource, ImageType } from './imageCells'
import type { ImageGroup } from './useImageCatalog'
import VendorLogo from './VendorLogo'

/** Below, the site an image comes from has no room for its name; its sheet has it. */
const WIDE = '@media (min-width:1300px)'
const SOURCE_SX = { display: 'none', [WIDE]: { display: 'table-cell' } }

/** The images one per row, as the newest of their versions; a row opens the sheet with all of them. */
export default function ImageTable({ groups, onOpen, onDeploy }: { groups: ImageGroup[]; onOpen: (group: ImageGroup) => void; onDeploy?: (image: CloudImage) => void }) {
  const t = useTranslations('templates.catalog')
  const tc = useTranslations('common')
  const specs = useSpecs()

  return (
    <Table size='small' sx={{ ...ROWS_SX, minWidth: 1080, '& td': { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }}>
      <TableHead>
        <TableRow>
          <TableCell sx={{ width: '20%' }}>{t('imageLabel')}</TableCell>
          <TableCell sx={{ width: '16%' }}>{t('versionLabel')}</TableCell>
          <TableCell sx={{ width: '15%' }}>{t('typeLabel')}</TableCell>
          <TableCell sx={{ width: '15%' }}>{specs.label}</TableCell>
          <TableCell sx={{ width: '7%' }}>{t('diskLabel')}</TableCell>
          <TableCell sx={SOURCE_SX}>{t('sourceLabel')}</TableCell>
          <TableCell sx={{ width: 110 }}>{tc('date')}</TableCell>
          {onDeploy && <TableCell sx={{ width: 130 }} />}
        </TableRow>
      </TableHead>
      <TableBody>
        {groups.map(group => {
          const image = group.versions[0]
          const others = group.versions.length - 1

          return (
            <TableRow key={group.key} hover data-testid={`image-row-${group.key}`} onClick={() => onOpen(group)} sx={{ cursor: 'pointer' }}>
              <TableCell>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, minWidth: 0 }}>
                  <Box sx={{ width: 18, flexShrink: 0, display: 'grid', placeItems: 'center' }}><VendorLogo vendor={image.vendor} size={18} /></Box>
                  <Link component='button' variant='body2' color='inherit' underline='hover' noWrap title={group.title} sx={{ fontWeight: 600 }}>{group.title}</Link>
                  {group.visibility && (
                    <Tooltip title={group.visibility.label}>
                      <Box component='i' className='ri-eye-line' role='img' aria-label={group.visibility.label} data-testid='catalog-visibility-badge' sx={{ fontSize: 16, color: 'text.secondary', flexShrink: 0 }} />
                    </Tooltip>
                  )}
                </Box>
              </TableCell>
              <TableCell>
                {group.isCustom ? '-' : image.version}
                {others > 0 && <Box component='span' sx={{ color: 'text.secondary' }}>{` ${t('otherVersions', { count: others })}`}</Box>}
              </TableCell>
              <TableCell><ImageType image={image} /></TableCell>
              <TableCell>{specs.of(image.recommendedCores, image.recommendedMemory)}</TableCell>
              <TableCell>{specs.disk(image.defaultDiskSize)}</TableCell>
              <TableCell sx={SOURCE_SX}><ImageSource image={image} /></TableCell>
              <TableCell><ImageDate image={image} /></TableCell>
              {onDeploy && <TableCell align='right'><DeployButton image={image} onDeploy={onDeploy} /></TableCell>}
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )
}

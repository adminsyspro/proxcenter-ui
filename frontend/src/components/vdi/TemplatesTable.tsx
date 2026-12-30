'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import { IconButton, Link, ListItemIcon, Menu, MenuItem, Table, TableBody, TableCell, TableHead, TableRow, Tooltip, Typography } from '@mui/material'

import { useSpecs } from '@/components/templates/catalogue/useSpecs'

import { GuestCell } from './glyphCells'
import { OneLine, ROWS_SX } from './OneLine'
import { BehindBadge, SystemCell, TemplateState, type TemplateAction } from './templateParts'
import type { VdiTemplateRow } from './types'

/** The templates one per row; a row opens the sheet of its template. */
export default function TemplatesTable({ templates, actionsOf, onOpen }: { templates: VdiTemplateRow[]; actionsOf: (template: VdiTemplateRow) => TemplateAction[]; onOpen: (template: VdiTemplateRow) => void }) {
  const t = useTranslations('vdi')
  const specs = useSpecs()
  const [menu, setMenu] = useState<{ at: HTMLElement; key: string } | null>(null)
  // Of the row as it is now, and closed with it.
  const about = menu && templates.find(x => x.key === menu.key)
  if (menu && !about) setMenu(null)

  return (
    <>
      <Table size='small' sx={{ ...ROWS_SX, minWidth: 1050 }}>
        <TableHead>
          <TableRow>
            <TableCell sx={{ width: '19%' }}>{t('templates.name')}</TableCell>
            <TableCell sx={{ width: '13%' }}>{t('templates.system')}</TableCell>
            <TableCell sx={{ width: 80 }}>{t('templates.versionLabel')}</TableCell>
            <TableCell sx={{ width: '13%' }}>{specs.label}</TableCell>
            <TableCell sx={{ width: '15%' }}>{t('templates.pools')}</TableCell>
            <TableCell sx={{ width: '18%' }}>{t('templates.source')}</TableCell>
            <TableCell>{t('templates.state')}</TableCell>
            <TableCell sx={{ width: 56 }} />
          </TableRow>
        </TableHead>
        <TableBody>
          {templates.map(x => {
            const pools = x.pools.map(p => p.name).join(', ')

            return (
              <TableRow key={x.key} hover data-testid={`vdi-template-row-${x.key}`} onClick={() => onOpen(x)} sx={{ cursor: 'pointer' }}>
                <TableCell>
                  <OneLine>
                    {/* As the inventory shows a template: without a power. */}
                    <i className='ri-file-copy-line' style={{ fontSize: 16, opacity: 0.8, flexShrink: 0 }} />
                    <Link component='button' variant='body2' color='inherit' underline='hover' noWrap title={x.name} sx={{ fontWeight: 600 }}>{x.name}</Link>
                  </OneLine>
                </TableCell>
                <TableCell><SystemCell system={x.system} name={x.systemName} /></TableCell>
                <TableCell><Typography variant='body2' noWrap>{x.version ?? '-'}</Typography></TableCell>
                <TableCell><Typography variant='body2' noWrap>{specs.of(x.cpu, x.memory === null ? null : x.memory / 1024 ** 2) ?? '-'}</Typography></TableCell>
                <TableCell><OneLine><Typography variant='body2' noWrap title={pools}>{pools || '-'}</Typography><BehindBadge template={x} /></OneLine></TableCell>
                <TableCell>{x.source ? <GuestCell name={x.source.name} vmid={x.source.vmid} power={x.source.power} /> : '-'}</TableCell>
                <TableCell><OneLine><TemplateState template={x} /></OneLine></TableCell>
                <TableCell align='right'>
                  <IconButton size='small' aria-label={t('templates.actions', { name: x.name })} aria-haspopup='menu' onClick={e => { e.stopPropagation(); setMenu({ at: e.currentTarget, key: x.key }) }}>
                    <i className='ri-more-2-fill' />
                  </IconButton>
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
      <Menu open={!!about} anchorEl={menu?.at} onClose={() => setMenu(null)}>
        {about && [...actionsOf(about)].reverse().map(a => {
          const item = (
            <MenuItem key={a.id} disabled={a.disabled} onClick={() => { setMenu(null); a.run() }}>
              <ListItemIcon><i className={a.icon} /></ListItemIcon>
              {a.label}
            </MenuItem>
          )

          // A disabled entry hears no pointer. The others stay children of the menu, for its arrow keys.
          return a.hint ? <Tooltip key={a.id} title={a.hint} placement='left'><span>{item}</span></Tooltip> : item
        })}
      </Menu>
    </>
  )
}

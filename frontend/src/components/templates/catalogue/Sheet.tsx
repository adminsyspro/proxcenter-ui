'use client'

import { useContext, type ReactNode } from 'react'

import { useTranslations } from 'next-intl'
import { Box, IconButton, Typography } from '@mui/material'

import { SheetContext } from './SheetDialog'

const CUT = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const

/** The top of a sheet: what it is about, then what can be done with it. */
export function SheetHead({ logo, title, subtitle, actions }: { logo: ReactNode; title: string; subtitle?: string | null; actions?: ReactNode }) {
  const t = useTranslations('common')
  const sheet = useContext(SheetContext)

  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 3.5, flexWrap: { xs: 'wrap', md: 'nowrap' } }}>
      <Box sx={{ width: 40, height: 40, flexShrink: 0, display: 'grid', placeItems: 'center' }}>{logo}</Box>
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Typography id={sheet?.titleId} component='h2' variant='h6' noWrap title={title} sx={{ fontSize: '1.125rem', lineHeight: 1.3 }}>{title}</Typography>
        {subtitle && <Typography variant='body2' noWrap title={subtitle} sx={{ color: 'text.secondary' }}>{subtitle}</Typography>}
      </Box>
      {sheet && (
        <IconButton size='small' aria-label={t('close')} onClick={sheet.close} sx={{ flexShrink: 0, order: { xs: 0, md: 2 } }}><i className='ri-close-line' /></IconButton>
      )}
      {actions && <Box sx={{ display: 'flex', gap: 2, flexShrink: 0, flexWrap: 'wrap', width: { xs: '100%', md: 'auto' } }}>{actions}</Box>}
    </Box>
  )
}

export interface Fact {
  label: string
  value: ReactNode
  /** The class of an icon, or a glyph. */
  icon: ReactNode
  /** For a value that is often long: twice the room. */
  wide?: boolean
}

/** What there is to know, side by side in one frame, each with its icon and its name. */
export function Facts({ facts }: { facts: Array<Fact | false | null> }) {
  return (
    <Box sx={{ mt: 5, border: 1, borderColor: 'divider', borderRadius: 1, overflow: 'hidden' }}>
      {/* The lines on the left and on top of the first ones go under the frame. */}
      <Box component='dl' sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', m: '-1px 0 0 -1px' }}>
        {facts.filter((f): f is Fact => !!f).map(({ label, value, icon, wide }) => (
          <Box key={label} sx={{ position: 'relative', minWidth: 0, pl: '56px', pr: 3, py: 3, borderLeft: 1, borderTop: 1, borderColor: 'divider', ...(wide && { gridColumn: 'span 2' }) }}>
            <Typography component='dt' variant='caption' noWrap sx={{ display: 'block', lineHeight: 1.4, color: 'text.secondary' }}>
              <Box component='span' aria-hidden sx={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', width: 32, height: 32, borderRadius: 1, bgcolor: 'action.hover', color: 'text.secondary', display: 'grid', placeItems: 'center', fontSize: 16 }}>
                {typeof icon === 'string' ? <i className={icon} /> : icon}
              </Box>
              {label}
            </Typography>
            <Typography component='dd' variant='body2' title={typeof value === 'string' ? value : undefined} sx={{ m: 0, fontWeight: 600, color: 'text.primary', ...CUT }}>{value}</Typography>
          </Box>
        ))}
      </Box>
    </Box>
  )
}

/** A framed part of a sheet, its tables included. */
export function SheetSection({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <Box component='section' sx={{ mt: 6 }}>
      <Box sx={{ mb: 1.5, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 3 }}>
        <Typography component='h3' variant='subtitle2' sx={{ color: 'text.primary', fontWeight: 600 }}>{title}</Typography>
        {action}
      </Box>
      <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, overflowX: 'auto', '& tbody td': { height: 43 }, '& tbody tr:last-of-type > td': { borderBottom: 0 } }}>{children}</Box>
    </Box>
  )
}

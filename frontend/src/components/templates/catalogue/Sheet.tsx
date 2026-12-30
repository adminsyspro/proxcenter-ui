'use client'

import { useContext, type ReactNode } from 'react'

import { useTranslations } from 'next-intl'
import { Box, IconButton, Typography } from '@mui/material'

import { SheetContext } from './SideSheet'

const CUT = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const

/** The top of a sheet: what it is about, then what can be done with it. */
export function SheetHead({ logo, title, subtitle, actions }: { logo: ReactNode; title: string; subtitle?: string | null; actions?: ReactNode }) {
  const t = useTranslations('common')
  const sheet = useContext(SheetContext)

  return (
    <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1.75, flexWrap: { xs: 'wrap', md: 'nowrap' } }}>
      <Box sx={{ width: 40, height: 40, flexShrink: 0, display: 'grid', placeItems: 'center' }}>{logo}</Box>
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Typography id={sheet?.titleId} component='h2' variant='h6' noWrap title={title} sx={{ lineHeight: 1.3 }}>{title}</Typography>
        {subtitle && <Typography variant='body2' noWrap title={subtitle} sx={{ color: 'text.secondary' }}>{subtitle}</Typography>}
      </Box>
      {sheet && (
        <IconButton size='small' aria-label={t('close')} onClick={sheet.close} sx={{ flexShrink: 0, order: { xs: 0, md: 2 } }}><i className='ri-close-line' /></IconButton>
      )}
      {actions && <Box sx={{ display: 'flex', gap: 1, flexShrink: 0, flexWrap: 'wrap', width: { xs: '100%', md: 'auto' } }}>{actions}</Box>}
    </Box>
  )
}

export interface Fact { label: string; value: ReactNode }

/** What there is to know, each under its name. */
export function Facts({ facts }: { facts: Array<Fact | false | null> }) {
  return (
    <Box component='dl' sx={{ display: 'flex', flexWrap: 'wrap', columnGap: 3.5, rowGap: 1.25, mt: 2.5, mb: 0 }}>
      {facts.filter((f): f is Fact => !!f).map(({ label, value }) => (
        <Box key={label} sx={{ minWidth: 0, maxWidth: '100%' }}>
          <Typography component='dt' variant='caption' sx={{ display: 'block', color: 'text.secondary' }}>{label}</Typography>
          <Typography component='dd' variant='body2' sx={{ m: 0, ...CUT }}>{value}</Typography>
        </Box>
      ))}
    </Box>
  )
}

/** A framed part of a sheet, its tables included. */
export function SheetSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Box component='section' sx={{ mt: 3 }}>
      <Typography component='h3' variant='subtitle2' sx={{ mb: 0.75 }}>{title}</Typography>
      <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, overflowX: 'auto', '& tbody tr:last-of-type > td': { borderBottom: 0 } }}>{children}</Box>
    </Box>
  )
}

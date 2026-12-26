'use client'

import { useTranslations } from 'next-intl'
import { Box, Checkbox, FormControlLabel, Typography } from '@mui/material'

import type { VdiPoolLeft } from '@/lib/vdi/poolsRemain'

/** What the three deletions take as `abandonVdiPools`: the pools that were shown, and no other. */
export const idsOf = (pools: VdiPoolLeft[]) => pools.map(p => p.id).join(',')

/** The address of a deletion that leaves `givenUp` behind. */
export const withGivenUp = (url: string, givenUp: string) => (givenUp ? `${url}?abandonVdiPools=${encodeURIComponent(givenUp)}` : url)

interface Props {
  pools: VdiPoolLeft[]
  /** The ids accepted so far: those of other pools do not count. */
  givenUp: string
  disabled?: boolean
  onChange: (givenUp: string) => void
}

/** Under the names of the VDI pools that keep a connection, a vDC or a tenant: deleting it all the same (roadmap#285). */
export default function AbandonVdiPools({ pools, givenUp, disabled, onChange }: Props) {
  const t = useTranslations('settings.vdiPoolsLeft')
  const ids = idsOf(pools)

  return (
    <Box sx={{ mt: 2 }}>
      <Typography variant='body2' sx={{ fontWeight: 600 }}>
        {t('counts', { pools: pools.length, desktops: pools.reduce((n, p) => n + p.desktops, 0) })}
      </Typography>
      <Typography variant='body2' sx={{ mt: 0.5, color: 'text.secondary' }}>
        {t(pools.some(p => p.domain) ? 'explainDomain' : 'explain')}
      </Typography>
      <FormControlLabel
        sx={{ mt: 1 }}
        control={<Checkbox size='small' color='error' checked={givenUp === ids} disabled={disabled} onChange={e => onChange(e.target.checked ? ids : '')} />}
        label={<Typography variant='body2'>{t('confirm')}</Typography>}
      />
    </Box>
  )
}

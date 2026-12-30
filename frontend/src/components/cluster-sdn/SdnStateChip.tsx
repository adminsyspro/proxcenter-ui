'use client'

import Chip from '@mui/material/Chip'
import Typography from '@mui/material/Typography'
import { useTranslations } from 'next-intl'

import type { SdnObjectState } from './sdnPending'

const COLORS = { new: 'info', changed: 'warning', deleted: 'error' } as const

/** Staged state of a zone, VNet or subnet; a dash once applied. */
export default function SdnStateChip({ state }: { state: SdnObjectState | null }) {
  const t = useTranslations()
  if (!state) {
    return <Typography variant="body2" sx={{ color: 'text.secondary', lineHeight: '52px' }}>—</Typography>
  }
  return <Chip size="small" variant="outlined" color={COLORS[state]} label={t(`sdn.state.${state}`)} />
}

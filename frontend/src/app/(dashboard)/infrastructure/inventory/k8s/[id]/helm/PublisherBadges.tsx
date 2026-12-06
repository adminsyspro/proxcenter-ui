'use client'
import { Box, Tooltip } from '@mui/material'
import { useTranslations } from 'next-intl'

function Badge({ icon, color, label }: { icon: string; color: string; label: string }) {
  return (
    <Tooltip title={label}>
      <Box component="i" className={icon} role="img" aria-label={label} sx={{ color, fontSize: 18, lineHeight: 1, display: 'inline-flex' }} />
    </Tooltip>
  )
}

/** Artifact Hub's trust marks on a chart, as coloured icons named by their tooltip. */
export function PublisherBadges({ verified, signed }: { verified?: boolean; signed?: boolean }) {
  const t = useTranslations('kubernetes.helm')
  if (!verified && !signed) return null
  return (
    <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
      {verified && <Badge icon="ri-verified-badge-fill" color="info.main" label={t('catalog.verified')} />}
      {signed && <Badge icon="ri-key-2-fill" color="success.main" label={t('catalog.signed')} />}
    </Box>
  )
}

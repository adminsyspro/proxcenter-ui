'use client'
import { Box, Chip, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import type { AccessGrants } from '@/lib/k8s/userAccess/plan'

export const TTL_CHOICES = [1, 2, 4, 8, 12, 24]

export const ROW_SX = { display: 'flex', alignItems: 'center', gap: 1.25, minHeight: 32 } as const
export const SECTION_SX = { fontWeight: 600, mb: 0.5 } as const
export const ROLE_CHIP_SX = { height: 22, fontSize: '0.75rem' } as const

/** A dot before a state: green when something is live, grey otherwise. */
export function Dot({ on }: Readonly<{ on: boolean }>) {
  return <Box component='span' sx={{ width: 8, height: 8, borderRadius: '50%', flexShrink: 0, bgcolor: on ? 'success.main' : 'text.disabled' }} />
}

/** What grants give, one row each: the whole cluster first, then each namespace, its role in a chip. */
export function GrantLines({ grants }: Readonly<{ grants: AccessGrants }>) {
  const t = useTranslations('kubernetes.userAccess')
  const namespaces = Object.entries(grants.namespaces)
  if (!grants.cluster && namespaces.length === 0) return <Typography variant='body2' color='text.secondary'>{t('noRights')}</Typography>
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column' }} data-testid='access-grants'>
      {grants.cluster && (
        <Box sx={ROW_SX}>
          <Box component='img' src='/images/kubernetes-logo.svg' alt='' sx={{ width: 16, height: 16 }} />
          <Typography variant='body2' sx={{ flex: 1 }}>{t('wholeCluster')}</Typography>
          <Tooltip title={t(`level.cluster.${grants.cluster}`)}>
            <Chip size='small' variant='outlined' label={t(`role.${grants.cluster}`)} sx={ROLE_CHIP_SX} />
          </Tooltip>
        </Box>
      )}
      {namespaces.map(([ns, role]) => (
        <Box key={ns} sx={ROW_SX}>
          <i className='ri-stack-line' style={{ fontSize: 16, opacity: 0.8 }} />
          <Typography variant='body2' noWrap sx={{ flex: 1, minWidth: 0 }}>{ns}</Typography>
          <Tooltip title={t(`level.namespace.${role}`, { namespace: ns })}>
            <Chip size='small' variant='outlined' label={t(`role.${role}`)} sx={ROLE_CHIP_SX} />
          </Tooltip>
        </Box>
      ))}
    </Box>
  )
}

export function downloadText(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/yaml' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  URL.revokeObjectURL(url)
}

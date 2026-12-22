'use client'

import { useTranslations } from 'next-intl'

import { Box, Chip, Paper, Typography } from '@mui/material'

import type { VniPolicy } from '@/lib/vdc/transport'

import MyCardHeader from './MyCardHeader'

interface Props {
  platformEdge: boolean
  vniPolicy: VniPolicy
}

const ROW_SX = {
  display: 'grid',
  gridTemplateColumns: '160px 260px minmax(0, 1fr)',
  alignItems: 'center',
  columnGap: 2,
  py: 1,
  borderBottom: '1px solid',
  borderColor: 'divider',
  '&:last-of-type': { borderBottom: 0 },
} as const

const CHIP_SX = { height: 22, width: 'fit-content', maxWidth: '100%' } as const

/**
 * The network model of the vDC: who supplies the L3 edge and how VNIs are
 * given out, so the tenant knows what to bring before its first guest cannot
 * reach anything.
 */
export default function MyNetworkModelCard({ platformEdge, vniPolicy }: Props) {
  const t = useTranslations('myVdc')
  const edgeLabel = t(platformEdge ? 'edgePlatform' : 'edgeTenant')
  const edgeIcon = platformEdge ? 'ri-router-line' : 'ri-user-settings-line'
  const transportLabel = t(vniPolicy.sharing === 'dedicated' ? 'vniTransportDedicated' : 'vniTransportShared')
  const vniDetail = vniPolicy.sharing === 'dedicated'
    ? t('vniPolicyDedicated')
    : vniPolicy.range
      ? t('vniPolicyShared', { start: vniPolicy.range.start, end: vniPolicy.range.end })
      : t('vniPolicySharedAuto')

  return (
    <Paper variant="outlined" sx={{ p: 2 }} data-testid="vdc-network-model">
      <MyCardHeader icon="ri-router-line" title={t('networkModelTitle')} />
      <Box sx={ROW_SX}>
        <Typography variant="body2" sx={{ color: 'text.secondary' }} noWrap>{t('edgeModelLabel')}</Typography>
        <Chip
          size="small"
          variant="outlined"
          color={platformEdge ? 'primary' : 'default'}
          icon={<i className={edgeIcon} style={{ fontSize: 13 }} />}
          label={edgeLabel}
          sx={CHIP_SX}
        />
        <Typography variant="body2" sx={{ color: 'text.secondary' }}>
          {t(platformEdge ? 'edgePlatformSupply' : 'edgeTenantSupply')}
        </Typography>
      </Box>
      <Box sx={ROW_SX}>
        <Typography variant="body2" sx={{ color: 'text.secondary' }} noWrap>{t('vniPolicyLabel')}</Typography>
        <Chip
          size="small"
          variant="outlined"
          icon={<i className="ri-share-line" style={{ fontSize: 13 }} />}
          label={transportLabel}
          sx={CHIP_SX}
        />
        <Typography variant="body2" sx={{ color: 'text.secondary' }}>{vniDetail}</Typography>
      </Box>
    </Paper>
  )
}

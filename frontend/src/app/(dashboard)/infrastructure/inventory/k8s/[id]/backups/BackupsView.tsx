'use client'
import NextLink from 'next/link'
import { Box, Button, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { NodeBackupsCard } from './NodeBackupsCard'

export const BACKUPS_ICON = 'ri-file-copy-line'

/**
 * The backups of a cluster, in one place: the Proxmox backups of its node
 * VMs today; the etcd snapshots and the application backups (Velero) will
 * join them as their own sections.
 */
export function BackupsView({ clusterId, refreshTick = 0 }: { clusterId: string; refreshTick?: number }) {
  const t = useTranslations('kubernetes.nodeBackups')
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2.5, width: '100%' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
        <i className={BACKUPS_ICON} style={{ fontSize: 20 }} />
        <Typography variant='h6' sx={{ fontSize: '1rem' }}>{t('nav')}</Typography>
        <Box sx={{ flex: 1 }} />
        <Button component={NextLink} href='/operations/backups' size='small' variant='outlined' endIcon={<i className='ri-arrow-right-up-line' style={{ fontSize: 14 }} />}>
          {t('openBackups')}
        </Button>
      </Box>
      <NodeBackupsCard clusterId={clusterId} refreshTick={refreshTick} />
    </Box>
  )
}

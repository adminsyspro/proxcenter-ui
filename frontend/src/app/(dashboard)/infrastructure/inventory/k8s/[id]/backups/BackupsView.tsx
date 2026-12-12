'use client'
import { useState } from 'react'
import NextLink from 'next/link'
import { Box, Button, Tab, Tabs, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { NodeBackupsCard } from './NodeBackupsCard'
import { EtcdSnapshotsSection } from './EtcdSnapshotsSection'
import { BackupStorageTab } from './BackupStorageTab'
import { VeleroTab } from './VeleroTab'

export const BACKUPS_ICON = 'ri-file-copy-line'

type BackupsTab = 'backups' | 'snapshots' | 'applications' | 'storage'
const TAB_ICON = { fontSize: 17 } as const

/**
 * The backups of a cluster, one tab each: the Proxmox backups of its node
 * VMs, its etcd snapshots, its applications (Velero) and the S3 storages
 * they go to (for whoever manages Kubernetes in the organization, as the
 * storages are shared).
 */
export function BackupsView({ clusterId, clusterName, refreshTick = 0, canManageStorage = false }: {
  clusterId: string
  clusterName: string
  refreshTick?: number
  canManageStorage?: boolean
}) {
  const t = useTranslations('kubernetes.nodeBackups')
  const tTabs = useTranslations('kubernetes.backupTabs')
  const [tab, setTab] = useState<BackupsTab>('backups')
  const shown: BackupsTab = tab === 'storage' && !canManageStorage ? 'backups' : tab

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, width: '100%' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
        <i className={BACKUPS_ICON} style={{ fontSize: 20 }} />
        <Typography variant='h6' sx={{ fontSize: '1rem' }}>{t('nav')}</Typography>
        <Box sx={{ flex: 1 }} />
        {shown === 'backups' && (
          <Button component={NextLink} href='/operations/backups' size='small' variant='outlined' endIcon={<i className='ri-arrow-right-up-line' style={{ fontSize: 14 }} />}>
            {t('openBackups')}
          </Button>
        )}
      </Box>
      <Tabs value={shown} onChange={(_, v: BackupsTab) => setTab(v)} sx={{ borderBottom: 1, borderColor: 'divider', minHeight: 40, '& .MuiTab-root': { minHeight: 40, gap: 0.75 }, '& .MuiTab-iconWrapper': { mr: 0 } }}>
        <Tab value='backups' iconPosition='start' icon={<i className={BACKUPS_ICON} style={TAB_ICON} />} label={tTabs('backups')} />
        <Tab value='snapshots' iconPosition='start' icon={<i className='ri-camera-line' style={TAB_ICON} />} label={tTabs('snapshots')} />
        <Tab value='applications' iconPosition='start' icon={<i className='ri-apps-2-line' style={TAB_ICON} />} label={tTabs('applications')} />
        {canManageStorage && <Tab value='storage' iconPosition='start' icon={<i className='ri-database-2-line' style={TAB_ICON} />} label={tTabs('storage')} />}
      </Tabs>
      {shown === 'backups' && <NodeBackupsCard clusterId={clusterId} refreshTick={refreshTick} />}
      {shown === 'snapshots' && <EtcdSnapshotsSection clusterId={clusterId} clusterName={clusterName} refreshTick={refreshTick} />}
      {shown === 'applications' && <VeleroTab clusterId={clusterId} />}
      {shown === 'storage' && <BackupStorageTab />}
    </Box>
  )
}

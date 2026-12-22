'use client'
import { Alert, Box, Button, MenuItem, Stack, TextField, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import type { DiskShortfall } from '@/lib/k8s/provision/placement'

import { HostOptionContent, type HostLoad } from './HostOptionContent'

/** One VM of the cluster being deployed and the host it goes on. */
export interface PlacementRow {
  name: string
  role: 'cp' | 'worker'
  index: number
  host: string
}

/**
 * Where each VM of the cluster goes. The hosts are proposed automatically
 * (control plane on distinct hosts, workers on the freest); the operator can
 * change any of them, and go back to the automatic spread.
 */
export function PlacementTable({ rows, hosts, edited, onHostChange, onAuto, sharedControlPlaneHosts, overloadedHosts, vmDatastore, diskShortfalls }: Readonly<{
  rows: PlacementRow[]
  hosts: HostLoad[]
  edited: boolean
  onHostChange: (role: 'cp' | 'worker', index: number, host: string) => void
  onAuto: () => void
  sharedControlPlaneHosts: string[]
  overloadedHosts: string[]
  vmDatastore: string
  diskShortfalls: DiskShortfall[]
}>) {
  const t = useTranslations('kubernetes.provision.topology')
  return (
    <Stack spacing={1.5}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
        <Typography variant="overline" sx={{ opacity: 0.6 }}>{t('placement')}</Typography>
        <Box sx={{ flex: 1 }} />
        <Button size="small" startIcon={<i className="ri-shuffle-line" />} onClick={onAuto} disabled={!edited}>
          {t('autoPlace')}
        </Button>
      </Box>
      <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', mt: -1 }}>{t('placementHelp')}</Typography>
      {rows.map(r => (
        <Box key={r.name} sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          <Typography variant="body2" noWrap title={r.name} sx={{ width: 220, flexShrink: 0 }}>{r.name}</Typography>
          <TextField
            select
            size="small"
            label={t('host')}
            value={hosts.some(h => h.node === r.host) ? r.host : ''}
            onChange={e => onHostChange(r.role, r.index, e.target.value)}
            sx={{ width: 320, ...SMALL_SELECT_SX }}
          >
            {hosts.map(h => (
              <MenuItem key={h.node} value={h.node}>
                <HostOptionContent host={h} />
              </MenuItem>
            ))}
          </TextField>
        </Box>
      ))}
      <PlacementAlerts vmDatastore={vmDatastore} diskShortfalls={diskShortfalls} sharedControlPlaneHosts={sharedControlPlaneHosts} overloadedHosts={overloadedHosts} />
    </Stack>
  )
}

/**
 * What the placement puts at risk: a thick datastore too small for its disks, a host carrying several
 * control-plane nodes, a host short of memory. Shown under the placement and again on the review, the
 * last screen before the deployment starts.
 */
export function PlacementAlerts({ vmDatastore, diskShortfalls, sharedControlPlaneHosts, overloadedHosts }: Readonly<{
  vmDatastore: string
  diskShortfalls: DiskShortfall[]
  sharedControlPlaneHosts: string[]
  overloadedHosts: string[]
}>) {
  const t = useTranslations('kubernetes.provision.topology')
  return (
    <>
      {sharedControlPlaneHosts.length > 0 && (
        <Alert severity="warning" variant="outlined">{t('sharedControlPlane', { hosts: sharedControlPlaneHosts.join(', ') })}</Alert>
      )}
      {diskShortfalls.length > 0 && (
        <Alert severity="warning" variant="outlined">
          {t('diskShort', {
            datastore: vmDatastore,
            hosts: diskShortfalls.map(d => t('diskShortHost', { host: d.host || t('sharedDatastore'), need: d.needGiB, avail: d.availGiB })).join(', '),
          })}
        </Alert>
      )}
      {overloadedHosts.length > 0 && (
        <Alert severity="warning" variant="outlined">{t('overloaded', { hosts: overloadedHosts.join(', ') })}</Alert>
      )}
    </>
  )
}

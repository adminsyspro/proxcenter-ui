'use client'

import { useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'

import { Box, CircularProgress, Divider, IconButton, LinearProgress, Paper, Stack, Tab, Tabs, Tooltip, Typography } from '@mui/material'
import { alpha, useTheme } from '@mui/material/styles'

import QuotaDonut from './QuotaDonut'
import MyVmsMetricsCharts from './MyVmsMetricsCharts'
import MyGreenCard from './MyGreenCard'
import MyGpuCard from './MyGpuCard'
import MyDatacentersMapCard from './MyDatacentersMapCard'
import MyNetworkModelCard from './MyNetworkModelCard'
import MyStorageForecastCard from './MyStorageForecastCard'
import MyVnetsCard from './MyVnetsCard'
import { MY_VDC_TABS, readTab, writeTab, type MyVdcTab } from './myVdcTabs'
import { DEFAULT_TRANSPORT, vniPolicyFor } from '@/lib/vdc/transport'
import VdcUsageHistoryChart from '@/components/vdc/VdcUsageHistoryChart'

interface Props {
  vdc: any
  onRefresh?: () => void
  refreshing?: boolean
}

const TAB_ICONS: Record<MyVdcTab, string> = {
  overview: 'ri-dashboard-line',
  compute: 'ri-cpu-line',
  network: 'ri-router-line',
  storage: 'ri-hard-drive-2-line',
  rse: 'ri-leaf-line',
}

/**
 * Tenant cockpit for a single vDC in tabs: overview (quotas and storage
 * tiers, usage history), compute (CPU and RAM of the VMs, GPU), network (VM network I/O, network model), storage (VM disk I/O)
 * and CSR (green footprint, data residency). Resource management
 * (VMs, VNets, storages, backups) lives in /infrastructure/inventory.
 */
export default function MyVdcOverview({ vdc, onRefresh, refreshing = false }: Props) {
  const t = useTranslations()
  const theme = useTheme()
  const accent = theme.palette.primary.main
  const usage = vdc.usage || {}
  const quota = vdc.quota || {}
  const unlimitedLabel = t('vdc.quotaUnlimited')
  const formatMbAsGb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`

  // Every storage the vDC can put disks on: its primary storage, then its
  // storage policies. A policy on the primary storage stands for it.
  const policies: any[] = Array.isArray(vdc.storagePolicies) ? vdc.storagePolicies : []
  const storageRows: Array<{ key: string; storageId: string; label: string; quotaMb: number | null }> = [
    ...(vdc.primaryStorage && !policies.some(sp => sp.storageId === vdc.primaryStorage)
      ? [{ key: `primary:${vdc.primaryStorage}`, storageId: vdc.primaryStorage, label: t('myVdc.primaryStorageUsage', { storage: vdc.primaryStorage }), quotaMb: null }]
      : []),
    ...policies.map(sp => ({
      key: `policy:${sp.policyId}`,
      storageId: sp.storageId,
      label: t('myVdc.storageTierUsage', { policy: sp.name }),
      quotaMb: sp.quotaMb ?? null,
    })),
  ]

  const [tab, setTab] = useState<MyVdcTab>(readTab)
  const selectTab = (next: MyVdcTab) => {
    setTab(next)
    writeTab(next)
  }

  const connectionIds = useMemo<string[]>(
    () => (vdc.connectionId ? [vdc.connectionId] : []),
    [vdc.connectionId],
  )

  // Network model (#904, roadmap#18): who provides the L3 edge and what the
  // tenant may do with the VNIs of its networks. Both are provider-set.
  const platformEdge = vdc.edgeModel === 'platform'
  const tr = vdc.transport ?? null
  const vniPolicy = vniPolicyFor({
    sharing: tr?.sharing === 'dedicated' ? 'dedicated' : DEFAULT_TRANSPORT.sharing,
    vniRangeStart: typeof tr?.vniRangeStart === 'number' ? tr.vniRangeStart : null,
    vniRangeEnd: typeof tr?.vniRangeEnd === 'number' ? tr.vniRangeEnd : null,
  })

  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        // The page height below the header, less the page's bottom padding
        // (24 px), so the usage history card can grow down to the bottom.
        minHeight: 'calc(100vh - 76px - 24px - var(--taskbar-height, 0px) - var(--top-banner-height, 0px))',
      }}
    >
      <Tabs
        value={tab}
        onChange={(_e, v: MyVdcTab) => selectTab(v)}
        variant="scrollable"
        scrollButtons="auto"
        // As tall as a side menu entry (33 px), so the tab labels line up
        // with "My datacenter" in the menu.
        sx={{
          minHeight: 33,
          borderBottom: 1,
          borderColor: 'divider',
          '& .MuiTab-root': { textTransform: 'none', fontSize: 13, minHeight: 33, py: 0 },
          '& .MuiTab-icon': { fontSize: 18, mr: 1 },
        }}
      >
        {MY_VDC_TABS.map((id) => (
          <Tab key={id} value={id} icon={<i className={TAB_ICONS[id]} />} iconPosition="start" label={t(`myVdc.tabs.${id}`)} />
        ))}
      </Tabs>

      {/* Only the open tab is mounted: each card reads its data when its tab opens. */}
      {tab === 'overview' && (
        <>
        {/* Block 1: Quota donuts — glassmorphism with subtle highlight */}
        <Paper
          variant="outlined"
          sx={{
            p: 2,
            position: 'relative',
            overflow: 'hidden',
            background: `linear-gradient(135deg, ${alpha(accent, 0.08)} 0%, ${alpha(theme.palette.background.paper, 0.98)} 50%, ${alpha(accent, 0.03)} 100%)`,
            borderColor: alpha(accent, 0.3),
            backdropFilter: 'blur(8px)',
            transition: 'border-color 0.2s, box-shadow 0.2s',
            '&:hover': {
              borderColor: alpha(accent, 0.5),
              boxShadow: `0 8px 32px ${alpha(accent, 0.15)}`,
            },
          }}
        >
          {/* Top-right highlight blob — the "reflet" */}
          <Box
            aria-hidden
            sx={{
              position: 'absolute',
              top: -50,
              right: -50,
              width: 200,
              height: 200,
              borderRadius: '50%',
              background: `radial-gradient(circle, ${alpha(accent, 0.12)} 0%, transparent 70%)`,
              pointerEvents: 'none',
            }}
          />
          <Box sx={{ position: 'relative' }}>
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1.5 }}>
              <Typography variant="subtitle1" sx={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className="ri-gauge-line" />
                {t('myVdc.quotas')}
              </Typography>
              {onRefresh && (
                <Tooltip title={t('common.refresh')}>
                  <span>
                    <IconButton
                      size="small"
                      onClick={onRefresh}
                      disabled={refreshing}
                      aria-label={t('common.refresh')}
                    >
                      {refreshing
                        ? <CircularProgress size={16} thickness={5} />
                        : <i className="ri-refresh-line" style={{ fontSize: 18 }} />}
                    </IconButton>
                  </span>
                </Tooltip>
              )}
            </Box>
            <Box
              sx={{
                display: 'grid',
                gap: 2,
                // 7 quota donuts now (vCPU, RAM, Storage, VMs, VNets,
                // Snapshots, Backups). 2 cols on phones, 4 on tablets,
                // a single row of 7 on desktop so the cockpit fits in one
                // glance without scrolling sideways.
                gridTemplateColumns: { xs: 'repeat(2, 1fr)', sm: 'repeat(4, 1fr)', md: 'repeat(7, 1fr)' },
                justifyItems: 'center',
              }}
            >
              <QuotaDonut icon="ri-cpu-line" label={t('vdc.maxVcpus')} used={usage.usedVcpus || 0} max={quota.maxVcpus} unlimitedLabel={unlimitedLabel} />
              <QuotaDonut
                icon="ri-ram-2-line"
                label={t('vdc.maxRam')}
                used={usage.usedRamMb || 0}
                max={quota.maxRamMb ?? null}
                formatValue={formatMbAsGb}
                unlimitedLabel={unlimitedLabel}
              />
              <QuotaDonut
                icon="ri-hard-drive-2-line"
                label={t('vdc.maxStorage')}
                used={usage.usedStorageMb || 0}
                max={quota.maxStorageMb ?? null}
                formatValue={formatMbAsGb}
                unlimitedLabel={unlimitedLabel}
              />
              <QuotaDonut icon="ri-computer-line" label={t('vdc.maxVms')} used={usage.usedVms || 0} max={quota.maxVms} unlimitedLabel={unlimitedLabel} />
              <QuotaDonut icon="ri-git-branch-line" label={t('vdc.maxVnets')} used={(vdc.vnets || []).length} max={quota.maxVnets} unlimitedLabel={unlimitedLabel} />
              <QuotaDonut
                icon="ri-camera-lens-line"
                label={t('vdc.maxSnapshots')}
                used={usage.usedSnapshots || 0}
                max={quota.maxSnapshots ?? null}
                unlimitedLabel={unlimitedLabel}
              />
              <QuotaDonut
                icon="ri-archive-line"
                label={t('vdc.maxBackups')}
                used={usage.usedBackups || 0}
                max={quota.maxBackups ?? null}
                unlimitedLabel={unlimitedLabel}
              />
            </Box>

            {/* Usage of each storage of the vDC (roadmap#309): the primary
                storage first, then each storage policy, with or without a
                quota. usedStorageByStorage is keyed by storageId and only
                counts the vDC's own volumes; a storage not metered yet reads
                0. A quota adds a bar; without one the figure stands alone. */}
            {storageRows.length > 0 && (
              <>
                {/* Visible separator: the storages are a sub-section of the
                    quota card, not an eighth donut. Accent-tinted like the
                    card's own border so it reads on the glass gradient in
                    both themes. */}
                <Divider sx={{ mt: 2.5, mb: 2, borderColor: alpha(accent, 0.25) }} />
                <Box>
                  <Typography
                    variant="subtitle2"
                    sx={{ fontWeight: 600, mb: 1.5, display: 'flex', alignItems: 'center', gap: 1 }}
                  >
                    <Box component="i" className="ri-hard-drive-2-line" sx={{ fontSize: 16, color: 'primary.main' }} />
                    {t('myVdc.storageTiersTitle')}
                  </Typography>
                  {storageRows.map(row => {
                    const usedMb = usage.usedStorageByStorage?.[row.storageId] ?? 0
                    const quotaMb = row.quotaMb
                    const pct = quotaMb == null ? 0 : Math.min(100, Math.round((usedMb / quotaMb) * 100))
                    // The bar clamps at 100 %, so a tier already over its
                    // quota is indistinguishable from one exactly at it:
                    // the alert icon carries that difference. Decorative,
                    // the used/quota figures next to it already say it.
                    const over = quotaMb != null && usedMb > quotaMb

                    return (
                      <Box key={row.key} sx={{ mt: 1.5 }}>
                        <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: quotaMb == null ? 0 : 0.5 }}>
                          <Box
                            component="i"
                            className="ri-database-2-line"
                            sx={{ fontSize: 14, color: 'text.secondary' }}
                          />
                          <Typography variant="caption">{row.label}</Typography>
                          <Box sx={{ flexGrow: 1 }} />
                          {over && (
                            <Box
                              aria-hidden
                              component="i"
                              className="ri-alarm-warning-line"
                              sx={{ fontSize: 14, color: 'error.main' }}
                            />
                          )}
                          <Typography variant="caption" sx={{ color: over ? 'error.main' : 'text.secondary' }}>
                            {quotaMb == null ? formatMbAsGb(usedMb) : `${formatMbAsGb(usedMb)} / ${formatMbAsGb(quotaMb)}`}
                          </Typography>
                        </Stack>
                        {quotaMb != null && (
                          <LinearProgress
                            variant="determinate"
                            value={pct}
                            color={pct >= 90 ? 'error' : 'primary'}
                            sx={{ height: 6, borderRadius: 1 }}
                          />
                        )}
                      </Box>
                    )
                  })}
                </Box>
              </>
            )}
          </Box>
        </Paper>

          {/* Usage history (#902): the quota counters over time, sampled on a
              schedule, with the CSV export of the shown range. */}
          <VdcUsageHistoryChart
            historyUrl={`/api/v1/vdcs/${encodeURIComponent(vdc.id)}/usage/history`}
            quota={quota}
            fill
          />

        </>
      )}

      {tab === 'compute' && (
        <>
          {/* The load of every VM of the vDC, CPU and RAM, then each VM's
              share and whether it is given more than it uses. */}
          <MyVmsMetricsCharts connectionIds={connectionIds} metrics={['cpu', 'ram']} table="compute" />
          {/* GPU contingent and the VMs that use it; renders nothing when the
              vDC has no GPU contingent or the license lacks the feature. */}
          <MyGpuCard vdcId={vdc.id} />
        </>
      )}

      {/* The network and disk I/O of every VM of the vDC over the last hour. */}
      {tab === 'network' && (
        <>
          <MyVmsMetricsCharts connectionIds={connectionIds} metrics={['net']} table="network" />
          {/* The networks of the vDC and how full their subnets are. */}
          <MyVnetsCard vdcId={vdc.id} />
          {/* Network model: the L3 edge responsibility and the VNI policy of
              the transport, so the tenant knows what to bring before its first
              guest cannot reach anything. */}
          <MyNetworkModelCard platformEdge={platformEdge} vniPolicy={vniPolicy} />
        </>
      )}
      {tab === 'storage' && (
        <>
          {/* When the storage quota fills up at the pace of the last 30 days. */}
          <MyStorageForecastCard vdcId={vdc.id} quotaMb={quota.maxStorageMb ?? null} usedMb={usage.usedStorageMb || 0} />
          <MyVmsMetricsCharts connectionIds={connectionIds} metrics={['io']} table="storage" />
        </>
      )}

      {tab === 'rse' && (
        <>
          <MyGreenCard vdcId={vdc.id} />
          <MyDatacentersMapCard vdcId={vdc.id} />
        </>
      )}
    </Box>
  )
}

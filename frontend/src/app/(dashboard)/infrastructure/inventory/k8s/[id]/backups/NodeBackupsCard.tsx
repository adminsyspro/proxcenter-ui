'use client'
import { useEffect, useState } from 'react'
import { Alert, Box, Chip, Table, TableBody, TableCell, TableHead, TableRow, Tooltip, Typography, useTheme } from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import { useRBAC } from '@/contexts/RBACContext'
import K8sLoading from '@/components/k8s/K8sLoading'
import type { NodeBackup, NodeBackupsReport } from '@/lib/k8s/server/nodeBackups'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { relativeTime } from '@/lib/platform/display'
import { StatusIcon } from '@/app/(dashboard)/infrastructure/inventory/components/TreeIcons'
import { KindIcon } from '../KindIcon'

type Report = NodeBackupsReport & { csiVolumes: number }
/** `now`: when the answer came, the reference of the relative dates. */
type State = { state: 'loading' } | { state: 'error' } | { state: 'ready'; report: Report; now: number }

/** While the PBS cache warms up, ask again this often, a few times. */
const PENDING_RETRY_MS = 15_000
const PENDING_RETRIES = 4
const CHIP_SX = { height: 22, fontSize: '0.75rem', flexShrink: 0 } as const

/** The state of one node VM: covered, left out on purpose, or not covered (and why). */
function coverageOf(n: NodeBackup): { tone: 'success' | 'default' | 'warning'; chip: 'covered' | 'optedOut' | 'notCovered'; detail: { key: string; jobs: string } | null } | null {
  const c = n.coverage
  if (!c) return null
  const jobs = c.jobIds.join(', ')
  if (c.covered) return { tone: 'success', chip: 'covered', detail: jobs ? { key: 'byJob', jobs } : null }
  if (c.reason === 'opted_out') return { tone: 'default', chip: 'optedOut', detail: { key: 'reason.opted_out', jobs } }
  return { tone: 'warning', chip: 'notCovered', detail: { key: `reason.${c.reason ?? 'no_job'}`, jobs } }
}

/**
 * Whether the Proxmox VMs behind the cluster's nodes are backed up: one row
 * per node with its VM, the PVE job that selects it (or why none does) and
 * its latest point on a Proxmox Backup Server. Says what these backups hold
 * and leave out (the Proxmox CSI driver attaches the persistent volumes with
 * backup=0). Read only, for whoever sees the whole cluster and the backups.
 */
export function NodeBackupsCard({ clusterId, refreshTick = 0 }: { clusterId: string; refreshTick?: number }) {
  const { hasPermission, hasPermissionOn, loading: rbacLoading } = useRBAC()
  const allowed = !rbacLoading && hasPermissionOn('k8s.view', 'k8sCluster', clusterId) && hasPermission('backup.view')
  const t = useTranslations('kubernetes.nodeBackups')
  const locale = useLocale()
  const theme = useTheme()
  const pveLogo = theme.palette.mode === 'dark' ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'
  const [data, setData] = useState<State>({ state: 'loading' })
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    if (!allowed) return
    const ac = new AbortController()
    fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/node-backups`, { signal: ac.signal, cache: 'no-store' })
      .then(async res => {
        const body = res.ok ? ((await res.json().catch(() => null)) as Report | null) : null
        setData(Array.isArray(body?.nodes) ? { state: 'ready', report: body, now: Date.now() } : { state: 'error' })
      })
      .catch(() => { if (!ac.signal.aborted) setData({ state: 'error' }) })
    return () => ac.abort()
  }, [allowed, clusterId, refreshTick, retry])

  const pending = data.state === 'ready' && data.report.pending
  useEffect(() => {
    if (!pending || retry >= PENDING_RETRIES) return
    const id = setTimeout(() => setRetry(n => n + 1), PENDING_RETRY_MS)
    return () => clearTimeout(id)
  }, [pending, retry])

  if (!allowed) return null

  const when = (iso: string) => new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })
  const nodeKind = kindByApiKind('node')
  const report = data.state === 'ready' ? data.report : null
  const now = data.state === 'ready' ? data.now : 0
  const withVm = report?.nodes.filter(n => n.vm) ?? []
  const covered = withVm.filter(n => n.coverage?.covered).length
  // What these backups hold and leave out: behind the info icon of the section title.
  const scope = report && report.csiVolumes > 0 ? t('scopeWithVolumes', { count: report.csiVolumes }) : t('scope')

  return (
    <Box component='section' data-testid='node-backups-section' sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
      <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1.5, flexWrap: 'wrap' }}>
        <Typography variant='subtitle1' sx={{ fontWeight: 600 }}>{t('title')}</Typography>
        {report && withVm.length > 0 && (
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('summary', { covered, total: withVm.length })}</Typography>
        )}
        {report && (
          <Tooltip title={scope} slotProps={{ tooltip: { sx: { maxWidth: 420 } } }}>
            <Box component='i' className='ri-information-line' tabIndex={0} aria-label={scope} data-testid='node-backups-scope' sx={{ fontSize: 16, color: 'text.secondary', cursor: 'help', alignSelf: 'center' }} />
          </Tooltip>
        )}
      </Box>

      {data.state === 'loading' && <K8sLoading minHeight={120} />}
      {data.state === 'error' && <Alert severity='error'>{t('error')}</Alert>}
      {report && report.nodes.length === 0 && <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('noNode')}</Typography>}
      {report && report.nodes.length > 0 && (
        <Box sx={{ overflowX: 'auto', border: '1px solid', borderColor: 'divider', borderRadius: 'var(--proxcenter-card-radius)' }}>
          <Table size='small' data-testid='node-backups'>
            <TableHead>
              <TableRow>
                <TableCell>{t('col.node')}</TableCell>
                <TableCell>{t('col.vm')}</TableCell>
                <TableCell>{t('col.coverage')}</TableCell>
                <TableCell>{t('col.latest')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {report.nodes.map(n => {
                const cov = coverageOf(n)
                const latestAgo = n.latest ? relativeTime(n.latest.at, now, locale) : null
                return (
                  <TableRow key={n.node} data-testid='node-backup-row' hover>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                        <KindIcon icon={nodeKind?.icon ?? 'ri-server-line'} iconImg={nodeKind?.iconImg} size={15} />
                        <span>{n.node}</span>
                      </Box>
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      {n.vm ? (
                        <Tooltip title={n.vm.name ? `${n.vm.connectionName} · ${n.vm.name}` : n.vm.connectionName}>
                          <Box component='span' data-testid='node-backup-vm' sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
                            <img src={pveLogo} alt='' width={14} height={14} style={{ opacity: 0.8 }} />
                            <span>{n.vm.pveNode}</span>
                            <Box component='span' sx={{ display: 'inline-flex', ml: 0.75 }}>
                              <StatusIcon type='vm' vmType={n.vm.type} status={n.vm.status ?? undefined} size={14} />
                            </Box>
                            <span>{n.vm.vmid}</span>
                          </Box>
                        </Tooltip>
                      ) : (
                        <Typography variant='inherit' sx={{ color: 'text.secondary' }} component='span'>{t(`unmatched.${n.unmatched ?? 'gone'}`)}</Typography>
                      )}
                    </TableCell>
                    <TableCell>
                      {cov && (
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                          <Chip size='small' variant='outlined' color={cov.tone} label={t(`state.${cov.chip}`)} sx={CHIP_SX} />
                          {cov.detail && (
                            <Typography variant='inherit' sx={{ color: 'text.secondary' }} noWrap component='span'>
                              {t(cov.detail.key, { jobs: cov.detail.jobs, tag: report.excludeTag })}
                            </Typography>
                          )}
                        </Box>
                      )}
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      {n.vm && (n.latest ? (
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                          <Tooltip title={n.latest.pbs ? t('latestOn', { date: when(n.latest.at), pbs: n.latest.pbs }) : when(n.latest.at)}>
                            <span>{latestAgo ?? when(n.latest.at)}</span>
                          </Tooltip>
                          {n.latest.verified && <Chip size='small' variant='outlined' color='success' label={t('verified')} sx={CHIP_SX} />}
                        </Box>
                      ) : (
                        <Typography variant='inherit' sx={{ color: 'text.secondary' }} component='span'>{pending ? t('latestPending') : t('noLatest')}</Typography>
                      ))}
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </Box>
      )}
    </Box>
  )
}

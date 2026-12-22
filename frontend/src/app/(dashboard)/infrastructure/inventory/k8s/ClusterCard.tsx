'use client'

import { Card, CardActionArea, CardContent, Box, Typography, Chip, Stack, IconButton, useTheme } from '@mui/material'
import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { UTIL_GRADIENT_CSS } from '@/lib/k8s/metrics'
import { isIntegrating } from '@/lib/k8s/clusterHealthStatus'
import { distroLogo } from '@/lib/k8s/distros'
import K8sSpinner from '@/components/k8s/K8sSpinner'

export type K8sHealthState = 'healthy' | 'degraded' | 'unreachable' | 'auth_failed' | 'stale' | 'unknown'

export type K8sClusterRow = {
  id: string
  name: string
  distro?: string
  source?: string
  apiServerUrl?: string
  version?: string | null
  healthState?: K8sHealthState
  healthDetail?: { nodesReady?: number; nodesTotal?: number } | null
  lastHealthAt?: string | null
  proxmoxConnectionId?: string | null
}

/** Map a health state to a MUI chip color. Reused by ClusterDetail. */
export function healthChipColor(state?: K8sHealthState): 'success' | 'warning' | 'error' | 'default' {
  switch (state) {
    case 'healthy':
      return 'success'
    case 'degraded':
    case 'stale':
      return 'warning'
    case 'unreachable':
    case 'auth_failed':
      return 'error'
    default:
      return 'default'
  }
}

/** Hex status-dot colour for the overlaid pastille (matches InventoryTree). */
export function healthDotColor(state?: K8sHealthState): string {
  switch (state) {
    case 'healthy': return '#4caf50'
    case 'degraded':
    case 'stale': return '#ff9800'
    case 'unreachable':
    case 'auth_failed': return '#f44336'
    default: return '#9e9e9e'
  }
}

/** Colour of the "ready/total nodes" figure: green all ready, red none, orange some. */
function nodesReadyColor(ready?: number | null, total?: number | null): string | undefined {
  const hasTotal = typeof total === 'number' && total > 0
  if (!hasTotal) return undefined
  const readyCount = ready ?? 0
  if (readyCount === total) return '#4caf50'
  if (readyCount === 0) return '#f44336'

  return '#ff9800'
}

/** Compact, locale-agnostic "checked N ago" relative time. Reused by ClusterDetail. */
export function formatChecked(iso?: string | null): string {
  if (!iso) return ''
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return ''
  const diffSec = Math.max(0, Math.round((Date.now() - then) / 1000))
  if (diffSec < 60) return `${diffSec}s`
  const diffMin = Math.round(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m`
  const diffHr = Math.round(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h`
  const diffDay = Math.round(diffHr / 24)
  return `${diffDay}d`
}

type Props = {
  cluster: K8sClusterRow
  onClick?: () => void
  /** Live enrichment, fetched once by the dashboard and passed down. */
  util?: { cpuPct: number; memPct: number } | null
  pods?: { count: number; truncated: boolean } | null
  /** Delete - shown only when provided (manage perm). */
  onDelete?: () => void
  /** Manual health re-check: button shown only when provided (wired by the dashboard). */
  onRecheck?: (id: string) => void
  /** True while a manual re-check is in flight: shows the loader instead of the chip. */
  rechecking?: boolean
  /** Download the cluster's kubeconfig: button shown only when provided (manage perm). */
  onDownloadKubeconfig?: (id: string) => void
  /** Resolved Proxmox connection name (falls back to the raw id when unresolved). */
  connectionName?: string | null
  /** Problems the fleet sweep found on the cluster; null until read. */
  problems?: { critical: number; warning: number } | null
}

/** Compact stat: icon + short text; optional coloured icon for state/perf. */
function MiniStat({ icon, text, color }: { icon: string; text: string; color?: string }) {
  return (
    <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', flexShrink: 0 }}>
      <i className={icon} style={{ fontSize: 14, opacity: color ? 0.95 : 0.55, color }} />
      <Typography variant="caption" sx={{ color: 'text.secondary' }}>{text}</Typography>
    </Stack>
  )
}

/**
 * Compact utilisation meter: icon + percentage above a thin gradient bar. The
 * bar uses the same green→red gradient as the cluster detail per-node bars, so
 * the colour tracks the value consistently across the app.
 */
function MiniMeter({ icon, value }: { icon: string; value: number }) {
  return (
    <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', flexShrink: 0 }}>
      <i className={icon} style={{ fontSize: 14, opacity: 0.55 }} />
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.25, width: 44 }}>
        <Typography variant="caption" sx={{ color: 'text.secondary', lineHeight: 1, fontVariantNumeric: 'tabular-nums' }}>
          {value}%
        </Typography>
        <Box sx={{ height: 4, borderRadius: 2, bgcolor: 'action.hover', overflow: 'hidden' }}>
          <Box
            sx={{
              width: `${value}%`,
              height: '100%',
              background: UTIL_GRADIENT_CSS,
              backgroundSize: value > 0 ? `${(100 / value) * 100}% 100%` : '100% 100%',
              backgroundPosition: 'left center',
            }}
          />
        </Box>
      </Box>
    </Stack>
  )
}

/**
 * Width of each column of the row, in pixels. Every column is drawn on every
 * card, empty when its figure is unknown, so the cards of the list line up.
 */
const COL_WIDTH = { distro: 170, nodes: 44, problems: 40, pods: 44, cpu: 64, ram: 64, connection: 120, health: 112, checked: 30 } as const

/**
 * Card width, in pixels, below which a column is left out: the least useful go
 * first, so a narrow panel keeps the name, the nodes, the problems and the
 * health instead of pushing the columns under the action buttons. Every card
 * of the list has the same width, so they still line up.
 */
const HIDE_BELOW: Partial<Record<keyof typeof COL_WIDTH, number>> = { connection: 1150, distro: 1000, cpu: 840, ram: 840, pods: 700, checked: 700 }

/** One column of the row: a fixed width, its content cut rather than pushed. */
function Col({ col, end, children }: { col: keyof typeof COL_WIDTH; end?: boolean; children?: ReactNode }) {
  const hideBelow = HIDE_BELOW[col]
  return (
    <Box
      data-col={col}
      style={{ width: COL_WIDTH[col] }}
      sx={{
        flexShrink: 0, minWidth: 0, display: 'flex', alignItems: 'center', justifyContent: end ? 'flex-end' : 'flex-start',
        ...(hideBelow ? { [`@container k8s-cluster-card (max-width: ${hideBelow - 1}px)`]: { display: 'none' } } : {}),
      }}
    >
      {children}
    </Box>
  )
}

export default function ClusterCard({ cluster, onClick, util, pods, onDelete, onRecheck, rechecking, onDownloadKubeconfig, connectionName, problems }: Props) {
  const t = useTranslations()
  const theme = useTheme()

  const ready = cluster.healthDetail?.nodesReady
  const total = cluster.healthDetail?.nodesTotal
  const checked = formatChecked(cluster.lastHealthAt)
  const distroVersion = [cluster.distro, cluster.version].filter(Boolean).join(' · ')

  const nodesColor = nodesReadyColor(ready, total)
  const healthLabel = t(`kubernetes.health.${cluster.healthState ?? 'unknown'}`)
  return (
    <Card variant="outlined" sx={{ containerType: 'inline-size', containerName: 'k8s-cluster-card' }}>
      <Box sx={{ display: 'flex', alignItems: 'center' }}>
      <CardActionArea onClick={onClick} sx={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
        <CardContent sx={{ py: 1.25, '&:last-child': { pb: 1.25 } }}>
          <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', minWidth: 0 }}>
            {/* While its first health check runs, the cluster's own logo turns. */}
            {isIntegrating(cluster) ? (
              <K8sSpinner size={18} label={t('kubernetes.health.integrating')} />
            ) : (
              <Box sx={{ position: 'relative', width: 18, height: 18, flexShrink: 0 }}>
                <img src="/images/kubernetes-logo.svg" alt="" width={18} height={18} style={{ display: 'block' }} />
                <Box
                  sx={{
                    position: 'absolute', bottom: -1, right: -1, width: 8, height: 8, borderRadius: '50%',
                    bgcolor: healthDotColor(cluster.healthState),
                    border: '1.5px solid', borderColor: 'background.paper',
                    boxShadow: cluster.healthState === 'healthy' ? `0 0 4px ${healthDotColor(cluster.healthState)}` : 'none',
                  }}
                />
              </Box>
            )}
            <Typography variant="subtitle1" sx={{ fontWeight: 600, flexShrink: 0 }} noWrap>
              {cluster.name}
            </Typography>
            {cluster.apiServerUrl && (
              <Typography variant="body2" noWrap sx={{ color: 'text.secondary', flex: 1, minWidth: 40 }}>
                {cluster.apiServerUrl}
              </Typography>
            )}
            <Col col="distro">
              {distroVersion && (
                <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', minWidth: 0 }} title={distroVersion}>
                  {cluster.distro && (
                    <img
                      src={distroLogo(cluster.distro)}
                      alt=""
                      width={14}
                      height={14}
                      style={{ display: 'block', flexShrink: 0, borderRadius: 2, objectFit: 'contain' }}
                    />
                  )}
                  <Typography variant="caption" sx={{ color: 'text.secondary' }} noWrap>
                    {distroVersion}
                  </Typography>
                </Stack>
              )}
            </Col>
            <Col col="nodes">
              {typeof total === 'number' && (
                <MiniStat icon="ri-server-line" text={`${ready ?? 0}/${total}`} color={nodesColor} />
              )}
            </Col>
            <Col col="problems">
              {problems && problems.critical + problems.warning > 0 && (
                <Box
                  component="span"
                  data-severity={problems.critical > 0 ? 'critical' : 'warning'}
                  title={t('kubernetes.fleet.counter', { critical: problems.critical, warning: problems.warning })}
                  sx={{
                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minWidth: 22, height: 18, px: 0.75, borderRadius: 9,
                    fontSize: '0.7rem', fontWeight: 700, color: 'common.white',
                    bgcolor: problems.critical > 0 ? 'error.main' : 'warning.main',
                  }}
                >
                  {problems.critical + problems.warning}
                </Box>
              )}
            </Col>
            <Col col="pods">
              {pods && (
                <MiniStat icon="ri-box-3-line" text={`${pods.count}${pods.truncated ? '+' : ''}`} />
              )}
            </Col>
            <Col col="cpu">{util && <MiniMeter icon="ri-cpu-line" value={util.cpuPct} />}</Col>
            <Col col="ram">{util && <MiniMeter icon="ri-ram-line" value={util.memPct} />}</Col>
            <Col col="connection">
              {cluster.proxmoxConnectionId && (
                <Chip
                  size="small"
                  variant="outlined"
                  icon={<i className="ri-server-line" style={{ fontSize: 14, marginLeft: 6 }} />}
                  label={connectionName ?? cluster.proxmoxConnectionId}
                  title={connectionName ?? cluster.proxmoxConnectionId}
                  sx={{ borderColor: theme.palette.divider, maxWidth: '100%' }}
                />
              )}
            </Col>
            <Col col="health">
              {rechecking || isIntegrating(cluster) ? (
                <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', minWidth: 0 }}>
                  {rechecking && <K8sSpinner size={14} />}
                  <Typography variant="caption" sx={{ color: 'text.secondary' }} noWrap>
                    {t(`kubernetes.health.${rechecking ? 'checking' : 'integrating'}`)}
                  </Typography>
                </Stack>
              ) : (
                <Chip
                  size="small"
                  color={healthChipColor(cluster.healthState)}
                  label={healthLabel}
                  title={healthLabel}
                  sx={{ maxWidth: '100%' }}
                />
              )}
            </Col>
            <Col col="checked" end>
              {checked && !rechecking && (
                <Typography
                  variant="caption"
                  title={t('kubernetes.health.lastChecked', { ago: checked })}
                  sx={{ color: 'text.secondary', opacity: 0.8 }}
                >
                  {checked}
                </Typography>
              )}
            </Col>
          </Stack>
        </CardContent>
      </CardActionArea>
      {(onRecheck || onDownloadKubeconfig || onDelete) && (
        <Stack direction="row" sx={{ flexShrink: 0, pr: 1 }}>
          {onRecheck && (
            <IconButton
              size="small"
              disabled={rechecking}
              onClick={(e) => { e.stopPropagation(); onRecheck(cluster.id) }}
              title={t('kubernetes.health.recheck')}
              aria-label={t('kubernetes.health.recheck')}
            >
              <i className="ri-refresh-line" style={{ fontSize: 18 }} />
            </IconButton>
          )}
          {onDownloadKubeconfig && (
            <IconButton
              size="small"
              onClick={(e) => { e.stopPropagation(); onDownloadKubeconfig(cluster.id) }}
              title={t('kubernetes.downloadKubeconfig')}
              aria-label={t('kubernetes.downloadKubeconfig')}
            >
              <i className="ri-download-line" style={{ fontSize: 18 }} />
            </IconButton>
          )}
          {onDelete && (
            <IconButton size="small" color="error" onClick={onDelete} title={t('common.delete')} aria-label={t('common.delete')}>
              <i className="ri-delete-bin-line" style={{ fontSize: 18 }} />
            </IconButton>
          )}
        </Stack>
      )}
      </Box>
    </Card>
  )
}

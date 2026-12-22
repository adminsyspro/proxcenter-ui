import type { ReactNode } from 'react'
import { Box, Button, ButtonBase, Skeleton, Tooltip, Typography, useTheme } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { useTranslations } from 'next-intl'
import type { FleetProblem } from '@/lib/k8s/fleet'
import type { ClusterTile, FleetOverview } from '@/lib/k8s/fleetOverview'
import { distroLogo } from '@/lib/k8s/distros'
import { relativeAge } from '@/lib/k8s/overviewCharts'
import CircularGauge from '@/components/dashboard/widgets/CircularGauge'
import { healthDotColor } from '../ClusterCard'
import { ProblemIcon, useProblemText } from './FleetProblems'
import { FleetNodeHistory } from './FleetNodeHistory'

export type OverviewTab = 'clusters' | 'problems'

const SEVERITY_COLOR = { critical: 'error.main', warning: 'warning.main' } as const

/** Green, orange past 75 %, red past 90 %: the dashboard's gauges. */
/** Theme vars do not go through alpha(): the dashboard's plain tints, per mode. */
const ink = (dark: boolean, a: number) => (dark ? `rgba(255,255,255,${a})` : `rgba(0,0,0,${a})`)

const usageColor = (pct: number) => (pct >= 90 ? '#f44336' : pct >= 75 ? '#ff9800' : '#4caf50')

const cores = (milli: number) => {
  const n = milli / 1000
  return Number.isInteger(n) ? String(n) : n.toFixed(1)
}
const gib = (bytes: number) => (bytes / 2 ** 30).toFixed(1)

/** The card every block of the overview sits in. */
function Panel({ icon, title, count, action, children, testId, sx, bodySx }: {
  icon: ReactNode; title: string; count?: ReactNode; action?: ReactNode; children: ReactNode; testId?: string; sx?: object; bodySx?: object
}) {
  return (
    <Box
      data-testid={testId}
      sx={{
        border: '1px solid', borderColor: 'divider', borderRadius: 'var(--proxcenter-card-radius)', bgcolor: 'background.paper',
        display: 'flex', flexDirection: 'column', minWidth: 0, ...sx,
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 2, py: 1.25, borderBottom: '1px solid', borderColor: 'divider' }}>
        <Box sx={{ display: 'flex', alignItems: 'center', color: 'text.secondary', fontSize: 18 }}>{icon}</Box>
        <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>{title}</Typography>
        {count !== undefined && <Typography variant="body2" sx={{ color: 'text.secondary' }}>{count}</Typography>}
        <Box sx={{ flex: 1 }} />
        {action}
      </Box>
      <Box sx={{ p: 2, flex: 1, minHeight: 0, ...bodySx }}>{children}</Box>
    </Box>
  )
}

/** A coloured dot and its words: "3 healthy". */
function Dot({ color, children }: { color: string; children: ReactNode }) {
  return (
    <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, whiteSpace: 'nowrap' }}>
      <Box component="span" sx={{ width: 7, height: 7, borderRadius: '50%', bgcolor: color, flexShrink: 0 }} />
      {children}
    </Box>
  )
}

/** A key figure on a dial; a click opens the tab behind it. */
function KeyFigure({ icon, label, value, max, center, color, detail, onClick }: {
  icon: ReactNode; label: string; value: number; max: number; center: ReactNode; color: string; detail: ReactNode; onClick: () => void
}) {
  const theme = useTheme()
  return (
    <ButtonBase
      onClick={onClick} aria-label={`${label}, ${typeof center === 'string' || typeof center === 'number' ? center : ''}`}
      sx={{
        flex: '1 1 240px', minWidth: 0, display: 'flex', alignItems: 'center', gap: 2, p: 2, textAlign: 'left', justifyContent: 'flex-start',
        border: '1px solid', borderColor: 'divider', borderRadius: 'var(--proxcenter-card-radius)', bgcolor: 'background.paper',
        transition: 'border-color 150ms', '&:hover': { borderColor: 'primary.main' },
      }}
    >
      <CircularGauge value={value} max={max} color={color} trackColor={ink(theme.palette.mode === 'dark', 0.1)} size="4.2em">
        <Box component="span" sx={{ fontWeight: 700, fontSize: '0.8em', lineHeight: 1 }}>{center}</Box>
      </CircularGauge>
      <Box sx={{ minWidth: 0 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, color: 'text.secondary' }}>
          {icon}
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>{label}</Typography>
        </Box>
        <Box sx={{ display: 'flex', flexWrap: 'wrap', columnGap: 1.25, rowGap: 0.25, mt: 0.75 }}>
          <Typography variant="caption" component="div" sx={{ color: 'text.secondary', display: 'flex', flexWrap: 'wrap', columnGap: 1.25, rowGap: 0.25 }}>{detail}</Typography>
        </Box>
      </Box>
    </ButtonBase>
  )
}

/** A thin usage bar with its figure. */
function Meter({ icon, label, pct }: { icon: string; label: string; pct: number }) {
  const dark = useTheme().palette.mode === 'dark'
  return (
    <Tooltip title={`${label} ${pct}%`}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flex: 1, minWidth: 0 }}>
        <Box component="i" className={icon} sx={{ fontSize: 14, color: 'text.secondary' }} />
        <Box sx={{ flex: 1, height: 5, borderRadius: 3, bgcolor: ink(dark, 0.1), overflow: 'hidden' }}>
          <Box sx={{ width: `${pct}%`, height: '100%', borderRadius: 3, bgcolor: usageColor(pct) }} />
        </Box>
        <Typography variant="caption" sx={{ minWidth: 30, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{pct}%</Typography>
      </Box>
    </Tooltip>
  )
}

/** One cluster of the mosaic: its state, distribution, host, figures and usage. */
function Tile({ tile: c, onOpen }: { tile: ClusterTile; onOpen: () => void }) {
  const t = useTranslations('kubernetes.fleet.overview')
  const tAll = useTranslations()
  const theme = useTheme()
  const dark = theme.palette.mode === 'dark'
  const dot = healthDotColor(c.healthState as never)
  const unreachable = c.healthState === 'unreachable' || c.healthState === 'auth_failed'
  return (
    <ButtonBase
      data-testid="fleet-tile" onClick={onOpen}
      sx={{
        display: 'flex', flexDirection: 'column', alignItems: 'stretch', justifyContent: 'space-between', gap: 1, p: 1.5, textAlign: 'left',
        border: '1px solid', borderColor: 'divider', borderRadius: 'var(--proxcenter-card-radius)',
        bgcolor: ink(dark, dark ? 0.02 : 0.01),
        transition: 'border-color 150ms', '&:hover': { borderColor: 'primary.main' },
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
        <Tooltip title={tAll(`kubernetes.health.${c.healthState ?? 'unknown'}`)}>
          <Box sx={{ width: 9, height: 9, borderRadius: '50%', bgcolor: dot, flexShrink: 0, boxShadow: c.healthState === 'healthy' ? `0 0 5px ${dot}` : 'none' }} />
        </Tooltip>
        <Typography variant="body2" noWrap sx={{ fontWeight: 600, flex: 1, minWidth: 0 }}>{c.name}</Typography>
        {c.critical > 0 && (
          <Tooltip title={t('criticalCount', { count: c.critical })}>
            <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.25, px: 0.75, borderRadius: 5, bgcolor: alpha(theme.palette.error.main, 0.15), color: 'error.main', fontSize: 12, fontWeight: 600 }}>
              <i className="ri-error-warning-fill" style={{ fontSize: 13 }} />{c.critical}
            </Box>
          </Tooltip>
        )}
        {c.warning > 0 && (
          <Tooltip title={t('warningCount', { count: c.warning })}>
            <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.25, px: 0.75, borderRadius: 5, bgcolor: alpha(theme.palette.warning.main, 0.15), color: 'warning.main', fontSize: 12, fontWeight: 600 }}>
              <i className="ri-alert-fill" style={{ fontSize: 13 }} />{c.warning}
            </Box>
          </Tooltip>
        )}
      </Box>

      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 0, color: 'text.secondary' }}>
        {c.version && (
          <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
            <img src={distroLogo(c.distro)} alt="" width={14} height={14} />
            <Typography variant="caption" noWrap>{c.version}</Typography>
          </Box>
        )}
        <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
          {c.host
            ? <img src={dark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={13} height={13} style={{ opacity: 0.85 }} />
            : <i className="ri-cloud-line" style={{ fontSize: 13 }} />}
          <Typography variant="caption" noWrap>{c.host ?? t('notOnProxmox')}</Typography>
        </Box>
      </Box>

      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, color: 'text.secondary' }}>
        <Tooltip title={t('nodes')}>
          <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
            <i className="ri-server-line" style={{ fontSize: 14 }} />
            <Typography variant="caption" sx={{ color: c.nodesTotal !== null && c.nodesReady !== c.nodesTotal ? 'warning.main' : 'text.primary' }}>
              {c.nodesTotal !== null ? `${c.nodesReady ?? 0}/${c.nodesTotal}` : '-'}
            </Typography>
          </Box>
        </Tooltip>
        <Tooltip title={t('pods')}>
          <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
            <i className="ri-box-3-line" style={{ fontSize: 14 }} />
            <Typography variant="caption" sx={{ color: 'text.primary' }}>{c.pods ?? '-'}</Typography>
          </Box>
        </Tooltip>
      </Box>

      {unreachable && <Typography variant="caption" sx={{ color: 'error.main' }}>{t('unreachableTile')}</Typography>}
      {!unreachable && c.cpuPct !== null && c.memPct !== null && (
        <Box sx={{ display: 'flex', gap: 1.5 }}>
          <Meter icon="ri-cpu-line" label="CPU" pct={c.cpuPct} />
          <Meter icon="ri-ram-line" label={t('memory')} pct={c.memPct} />
        </Box>
      )}
      {!unreachable && (c.cpuPct === null || c.memPct === null) && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('notMeasured')}</Typography>}
    </ButtonBase>
  )
}

/** The icon of a problem's cause. */
const REASON_ICON: Record<string, string> = {
  restarting: 'ri-restart-line', crashLoop: 'ri-loop-left-line', imagePull: 'ri-download-cloud-2-line', oomKilled: 'ri-ram-line',
  configError: 'ri-settings-3-line', podFailed: 'ri-close-circle-line', evicted: 'ri-logout-box-r-line', unschedulable: 'ri-calendar-close-line',
  pending: 'ri-time-line', workloadDown: 'ri-stack-line', workloadDegraded: 'ri-stack-line', jobFailed: 'ri-play-circle-line',
  pvcPending: 'ri-hard-drive-2-line', nodeNotReady: 'ri-server-line', nodePressure: 'ri-dashboard-3-line', nodeCordoned: 'ri-forbid-line',
  clusterUnreachable: 'ri-wifi-off-line', certExpiring: 'ri-shield-keyhole-line',
}

/**
 * The tenant's clusters at a glance: key figures on dials, a tile per cluster,
 * the capacity in use, the usage of every node, the problems by cause and
 * the gravest of them.
 */
export function FleetOverviewPanel({ overview: o, problemsLoaded, onTab, onOpenCluster, onOpenProblem }: {
  overview: FleetOverview
  /** The sweep's problems are known (false while they load). */
  problemsLoaded: boolean
  onTab: (tab: OverviewTab) => void
  onOpenCluster: (id: string) => void
  onOpenProblem: (p: FleetProblem) => void
}) {
  const t = useTranslations('kubernetes.fleet.overview')
  const tFleet = useTranslations('kubernetes.fleet')
  const theme = useTheme()
  const dark = theme.palette.mode === 'dark'
  const { mainReason, objectName } = useProblemText()
  const reasonLabel = (r: string) => (tFleet.has(`reasonShort.${r}`) ? tFleet(`reasonShort.${r}`) : r)
  const green = theme.palette.success.main
  const orange = theme.palette.warning.main
  const red = theme.palette.error.main
  const totalProblems = o.problems.critical + o.problems.warning
  const allHealthy = o.clusters.healthy === o.clusters.total

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pb: 2 }}>
      <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap' }}>
        <KeyFigure
          icon={<img src="/images/kubernetes-logo.svg" alt="" width={15} height={15} />} label={t('clusters')}
          value={o.clusters.healthy} max={o.clusters.total} center={o.clusters.total}
          color={allHealthy ? green : o.clusters.unreachable > 0 ? red : orange} onClick={() => onTab('clusters')}
          detail={<>
            <Dot color={green}>{t('healthy', { count: o.clusters.healthy })}</Dot>
            {o.clusters.degraded > 0 && <Dot color={orange}>{t('degraded', { count: o.clusters.degraded })}</Dot>}
            {o.clusters.unreachable > 0 && <Dot color={red}>{t('unreachable', { count: o.clusters.unreachable })}</Dot>}
          </>}
        />
        <KeyFigure
          icon={<i className="ri-server-line" style={{ fontSize: 15 }} />} label={t('nodes')}
          value={o.nodes.ready} max={o.nodes.total} center={`${o.nodes.ready}/${o.nodes.total}`}
          color={o.nodes.ready === o.nodes.total ? green : orange} onClick={() => onTab('clusters')}
          detail={o.nodes.ready === o.nodes.total
            ? <Dot color={green}>{t('nodesAllReady')}</Dot>
            : <Dot color={orange}>{t('nodesNotReady', { count: o.nodes.total - o.nodes.ready })}</Dot>}
        />
        <KeyFigure
          icon={<i className="ri-box-3-line" style={{ fontSize: 15 }} />} label={t('pods')}
          value={o.pods.running} max={o.pods.count} center={o.pods.count}
          color={o.pods.failed > 0 ? orange : green} onClick={() => onTab('clusters')}
          detail={<>
            <Dot color={green}>{t('running', { count: o.pods.running })}</Dot>
            {o.pods.pending > 0 && <Dot color={orange}>{t('pending', { count: o.pods.pending })}</Dot>}
            {o.pods.failed > 0 && <Dot color={red}>{t('failed', { count: o.pods.failed })}</Dot>}
          </>}
        />
        <KeyFigure
          icon={<i className="ri-error-warning-line" style={{ fontSize: 15 }} />} label={t('problems')}
          value={o.problems.critical} max={Math.max(1, totalProblems)} center={problemsLoaded ? totalProblems : '-'}
          color={o.problems.critical > 0 ? red : orange} onClick={() => onTab('problems')}
          detail={problemsLoaded ? <>
            <Dot color={red}>{t('critical', { count: o.problems.critical })}</Dot>
            <Dot color={orange}>{t('warnings', { count: o.problems.warning })}</Dot>
          </> : t('loading')}
        />
      </Box>

      <Box sx={{ display: 'grid', gap: 2, gridTemplateColumns: { xs: '1fr', lg: 'minmax(0, 2fr) minmax(0, 1fr)' }, alignItems: 'stretch' }}>
        <Panel
          testId="fleet-mosaic" icon={<img src="/images/kubernetes-logo.svg" alt="" width={18} height={18} />} title={t('clusters')} count={o.clusters.total}
          action={<Button size="small" onClick={() => onTab('clusters')}>{t('seeList')}</Button>}
          bodySx={{ display: 'flex', flexDirection: 'column' }}
        >
          {/* The tiles fill the block's height, set by the capacity beside it. */}
          <Box data-testid="fleet-tiles" sx={{ flex: 1, display: 'grid', gap: 1.5, gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))', gridAutoRows: 'minmax(min-content, 1fr)' }}>
            {o.tiles.map(tile => <Tile key={tile.id} tile={tile} onOpen={() => onOpenCluster(tile.id)} />)}
          </Box>
        </Panel>

        <Panel testId="fleet-capacity" icon={<i className="ri-dashboard-3-line" />} title={t('capacity')} count={o.capacity ? t('capacityDetail', { count: o.capacity.clusters }) : undefined}>
          {o.capacity ? (
            <Box sx={{ display: 'flex', justifyContent: 'space-around', alignItems: 'center', height: '100%', gap: 2, py: 1 }}>
              {[
                { label: 'CPU', icon: 'ri-cpu-line', pct: o.capacity.cpuPct, detail: t('coresOf', { used: cores(o.capacity.cpuUsedMilli), total: cores(o.capacity.cpuAllocMilli) }) },
                { label: t('memory'), icon: 'ri-ram-line', pct: o.capacity.memPct, detail: t('gibOf', { used: gib(o.capacity.memUsedBytes), total: gib(o.capacity.memAllocBytes) }) },
              ].map(g => (
                <Box key={g.label} sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1 }}>
                  <CircularGauge value={g.pct} color={usageColor(g.pct)} trackColor={ink(dark, 0.1)} size="6.5em">
                    <Box component="span" sx={{ fontWeight: 700, fontSize: '0.75em' }}>{g.pct}%</Box>
                  </CircularGauge>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                    <i className={g.icon} style={{ fontSize: 15, opacity: 0.7 }} />
                    <Typography variant="body2" sx={{ fontWeight: 600 }}>{g.label}</Typography>
                  </Box>
                  <Typography variant="caption" sx={{ color: 'text.secondary' }}>{g.detail}</Typography>
                </Box>
              ))}
            </Box>
          ) : (
            <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('noCapacity')}</Typography>
          )}
        </Panel>
      </Box>

      <FleetNodeHistory clusters={o.tiles} />

      <Panel
          testId="fleet-top-problems" icon={<i className="ri-error-warning-line" />} title={t('topProblems')} count={problemsLoaded ? totalProblems : undefined}
          action={problemsLoaded && totalProblems > 0 ? <Button size="small" onClick={() => onTab('problems')}>{t('seeAll')}</Button> : undefined}
        >
          {!problemsLoaded && Array.from({ length: 3 }, (_, i) => <Skeleton key={i} variant="rounded" height={32} sx={{ mb: 0.75 }} />)}
          {problemsLoaded && totalProblems === 0 && (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, color: 'success.main' }}>
              <i className="ri-checkbox-circle-line" style={{ fontSize: 18 }} />
              <Typography variant="body2">{t('noProblem')}</Typography>
            </Box>
          )}
          {problemsLoaded && totalProblems > 0 && (
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <Box data-testid="fleet-reasons" sx={{ display: 'grid', gap: 1, gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))' }}>
                {o.reasons.map(r => {
                  const c = r.critical ? theme.palette.error.main : theme.palette.warning.main
                  return (
                    <ButtonBase
                      key={r.reason} onClick={() => onTab('problems')} title={reasonLabel(r.reason)}
                      sx={{
                        display: 'flex', alignItems: 'center', gap: 1.25, p: 1.25, justifyContent: 'flex-start', textAlign: 'left', minWidth: 0, overflow: 'hidden',
                        border: '1px solid', borderColor: 'divider', borderRadius: 'var(--proxcenter-card-radius)',
                        transition: 'border-color 150ms', '&:hover': { borderColor: 'primary.main' },
                      }}
                    >
                      <Box sx={{ width: 34, height: 34, borderRadius: 1.5, display: 'grid', placeItems: 'center', bgcolor: alpha(c, 0.14), color: c, flexShrink: 0 }}>
                        <i className={REASON_ICON[r.reason] ?? 'ri-error-warning-line'} style={{ fontSize: 18 }} />
                      </Box>
                      <Box sx={{ minWidth: 0 }}>
                        <Typography sx={{ fontWeight: 700, fontSize: '1.15rem', lineHeight: 1.1, fontVariantNumeric: 'tabular-nums' }}>{r.count}</Typography>
                        <Typography variant="caption" sx={{ color: 'text.secondary' }} noWrap component="div">{reasonLabel(r.reason)}</Typography>
                      </Box>
                    </ButtonBase>
                  )
                })}
              </Box>
              <Box>
                {o.topProblems.map(p => (
                  <ButtonBase
                    key={`${p.clusterId}/${p.key}`} onClick={() => onOpenProblem(p)}
                    aria-label={`${objectName(p)}, ${p.clusterName ?? p.clusterId}, ${mainReason(p)}`}
                    sx={{
                      display: 'grid', gridTemplateColumns: 'auto minmax(0, 1.3fr) minmax(0, 0.9fr) minmax(0, 1.6fr) 44px', alignItems: 'center', columnGap: 2,
                      width: '100%', px: 1, py: 0.9, borderRadius: 1, textAlign: 'left', borderBottom: '1px solid', borderColor: 'divider',
                      '&:last-of-type': { borderBottom: 'none' }, '&:hover': { bgcolor: 'action.hover' },
                    }}
                  >
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                      <Box sx={{ width: 8, height: 8, borderRadius: '50%', flexShrink: 0, bgcolor: SEVERITY_COLOR[p.severity] }} aria-label={tFleet(p.severity)} />
                      <Box sx={{ display: 'flex', color: 'text.secondary' }}><ProblemIcon kind={p.kind} /></Box>
                    </Box>
                    <Box sx={{ minWidth: 0 }}>
                      <Typography variant="body2" noWrap sx={{ fontWeight: 600 }}>{objectName(p)}</Typography>
                      {p.namespace && <Typography variant="caption" sx={{ color: 'text.secondary' }} noWrap component="div">{p.namespace}</Typography>}
                    </Box>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
                      <img src="/images/kubernetes-logo.svg" alt="" width={13} height={13} />
                      <Typography variant="body2" noWrap>{p.clusterName ?? p.clusterId}</Typography>
                    </Box>
                    <Typography variant="body2" sx={{ color: 'text.secondary' }} noWrap>{mainReason(p)}</Typography>
                    <Typography variant="caption" sx={{ color: 'text.secondary', textAlign: 'right' }}>{relativeAge(p.firstSeen)}</Typography>
                  </ButtonBase>
                ))}
              </Box>
            </Box>
          )}
        </Panel>
    </Box>
  )
}

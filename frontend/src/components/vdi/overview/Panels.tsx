'use client'

import { forwardRef } from 'react'

import { useLocale, useTranslations } from 'next-intl'
import { Box, Chip, Table, TableBody, TableCell, TableHead, TableRow, Tooltip, Typography, alpha } from '@mui/material'
import { useTheme } from '@mui/material/styles'

import { GuestGlyph } from '@/components/ui/glyphs'

import { formatBytes } from '@/utils/format'

import { ErrorText } from '../PortalFields'
import { protocolText, vdiUserLine, type VdiOverviewData } from '../types'
import { alertAbout, alertKey, OverviewBar, Panel, STATE_ORDER, openRowProps, pct, sessionDuration, stateColor, WARNING_ALERTS } from './shared'

const ALERT_ICONS = {
  pool_full: 'ri-alarm-warning-line',
  desktop_error: 'ri-error-warning-line',
  pool_error: 'ri-stack-line',
  computers_stuck: 'ri-link-unlink-m',
  portal_never_seen: 'ri-door-open-line',
  server_trial_ending: 'ri-hourglass-line',
  domain_unreachable: 'ri-organization-chart',
  domain_certificate: 'ri-organization-chart',
  domain_refused: 'ri-organization-chart',
  domain_locked: 'ri-organization-chart',
} as const

/** Open problems of the tenant; a click on one of a pool opens its desktops. Forwards its ref so the Alerts tile can scroll here. */
export const AlertsCard = forwardRef<HTMLDivElement, { alerts: VdiOverviewData['alerts']; pools: VdiOverviewData['pools']; onOpen?: (poolId: string) => void }>(function AlertsCard({ alerts, pools, onOpen }, ref) {
  const t = useTranslations('vdi')

  return (
    <div ref={ref} style={{ height: '100%' }}>
      <Panel title={t('overview.alerts')} testId='vdi-alerts-card'>
        {alerts.length === 0 && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, color: 'success.main' }}>
            <i className='ri-checkbox-circle-line' />
            <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('overview.noAlert')}</Typography>
          </Box>
        )}
        {alerts.map(a => {
          const { poolId } = a
          const { sx, ...open } = openRowProps(onOpen && poolId ? () => onOpen(poolId) : undefined)
          return (
            <Box key={`${a.kind}-${a.desktopId ?? a.portalId ?? a.domainId ?? a.poolId}`} data-testid={`vdi-alert-${a.kind}`} {...open} sx={{ display: 'flex', alignItems: 'center', gap: 1, ...sx }}>
              <Box component='i' className={ALERT_ICONS[a.kind]} sx={{ color: WARNING_ALERTS.includes(a.kind) ? 'warning.main' : 'error.main' }} />
              <Typography variant='body2'>
                {t(alertKey(a, pools), { name: a.name, count: a.count ?? 0 })}
                {a.code && <> (<ErrorText code={a.code} about={alertAbout(a, pools)} />)</>}
              </Typography>
            </Box>
          )
        })}
      </Panel>
    </div>
  )
})

/** One row per pool, like the clusters of DRS: names, state chips and occupancy; a click opens its desktops. */
export function PoolRows({ pools, onOpen }: { pools: VdiOverviewData['pools']; onOpen?: (poolId: string) => void }) {
  const t = useTranslations('vdi')
  const theme = useTheme()

  return (
    <Panel title={t('overview.pools')}>
      {pools.length === 0 && <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('pools.empty')}</Typography>}
      {pools.map(p => (
        <Box
          key={p.id}
          role={onOpen ? 'button' : undefined}
          tabIndex={onOpen ? 0 : undefined}
          data-testid={`vdi-overview-pool-${p.id}`}
          onClick={() => onOpen?.(p.id)}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen?.(p.id) } }}
          sx={{
            display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap', px: 1.5, py: 1, border: 1, borderColor: 'divider', borderRadius: 2,
            cursor: onOpen ? 'pointer' : 'default', '&:hover': { borderColor: onOpen ? 'primary.main' : 'divider', bgcolor: alpha(theme.palette.text.primary, 0.02) },
            opacity: p.enabled ? 1 : 0.65,
          }}
        >
          <Box sx={{ minWidth: 0, flex: '1 1 200px' }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <Tooltip title={p.name}><Typography variant='subtitle2' noWrap sx={{ fontWeight: 700 }}>{p.name}</Typography></Tooltip>
              {!p.enabled && <Chip size='small' variant='outlined' label={t('overview.disabled')} sx={{ height: 18, fontSize: '0.6rem' }} />}
            </Box>
            <Tooltip title={`${p.templateName ?? '-'} · ${p.connectionName}`}><Typography variant='caption' noWrap sx={{ color: 'text.secondary', display: 'block' }}>{`${p.templateName ?? '-'} · ${p.connectionName}`}</Typography></Tooltip>
          </Box>
          <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, flex: '1 1 220px' }}>
            {STATE_ORDER.filter(s => p.byState[s] > 0).map(s => (
              <Chip
                key={s}
                size='small'
                label={p.type === 'apps' && s === 'ready' ? t('overview.serversReady', { count: p.byState[s] }) : `${p.byState[s]} ${t(`overview.states.${s}`)}`}
                sx={{ height: 20, fontSize: '0.65rem', bgcolor: alpha(stateColor(theme, s), 0.14), color: stateColor(theme, s), fontWeight: 600 }}
              />
            ))}
          </Box>
          <Box sx={{ width: 150, flexShrink: 0 }}>
            {/* Servers are never held by somebody: those ready, without the gauge that turns red when full. */}
            <Typography variant='caption' sx={{ color: 'text.secondary', fontVariantNumeric: 'tabular-nums' }}>{`${p.type === 'apps' ? p.ready : p.held} / ${p.maxSize}`}</Typography>
            {p.type !== 'apps' && <OverviewBar value={pct(p.held, p.maxSize)} />}
          </Box>
        </Box>
      ))}
    </Panel>
  )
}

/** The latest sessions as a table; the portal column is for the provider tenant. */
export function RecentSessions({ sessions, showPortal, onOpen }: { sessions: VdiOverviewData['recentSessions']; showPortal: boolean; onOpen?: (sessionId: string) => void }) {
  const t = useTranslations('vdi')
  const locale = useLocale()
  const theme = useTheme()

  return (
    <Panel title={t('overview.recentSessions')}>
      {sessions.length === 0 ? (
        <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('sessions.empty')}</Typography>
      ) : (
        <Table size='small' sx={{ tableLayout: 'fixed' }}>
          <TableHead>
            <TableRow>
              <TableCell sx={{ width: 120 }}>{t('overview.status')}</TableCell>
              <TableCell>{t('desktops.user')}</TableCell>
              <TableCell sx={{ width: '16%' }}>{t('desktops.name')}</TableCell>
              <TableCell sx={{ width: 80 }}>{t('sessions.protocol')}</TableCell>
              {showPortal && <TableCell sx={{ width: '12%' }}>{t('sessions.portal')}</TableCell>}
              <TableCell sx={{ width: '17%' }}>{t('sessions.started')}</TableCell>
              <TableCell sx={{ width: 110 }}>{t('sessions.duration')}</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {sessions.map(s => (
              <TableRow key={s.id} hover data-testid={`vdi-overview-session-${s.id}`} {...openRowProps(onOpen ? () => onOpen(s.id) : undefined)}>
                <TableCell>
                  <Chip
                    size='small'
                    icon={<GuestGlyph status={s.endedAt ? undefined : 'running'} dotBorder={theme.palette.background.paper} />}
                    label={s.endedAt ? t('overview.ended') : t('overview.inProgress')}
                    sx={{ height: 20, fontSize: '0.65rem', fontWeight: 600, bgcolor: s.endedAt ? alpha(theme.palette.text.primary, 0.06) : alpha(theme.palette.success.main, 0.14), color: s.endedAt ? 'text.secondary' : 'success.main' }}
                  />
                </TableCell>
                <TableCell>
                  <Tooltip title={s.vdiUserName ? `${s.vdiUserName} · ${vdiUserLine({ email: s.vdiUserEmail, realmKind: s.vdiUserRealmKind, realmName: s.vdiUserRealm })}` : vdiUserLine({ email: s.vdiUserEmail, realmKind: s.vdiUserRealmKind, realmName: s.vdiUserRealm })}>
                    <Typography variant='body2' noWrap>{vdiUserLine({ email: s.vdiUserEmail, realmKind: s.vdiUserRealmKind, realmName: s.vdiUserRealm })}</Typography>
                  </Tooltip>
                </TableCell>
                <TableCell><Typography variant='body2' noWrap>{s.desktopName}</Typography></TableCell>
                <TableCell><Typography variant='body2' noWrap>{protocolText(t as any, s.protocol)}</Typography></TableCell>
                {showPortal && <TableCell><Typography variant='body2' noWrap>{s.portalName ?? '-'}</Typography></TableCell>}
                <TableCell><Typography variant='body2' noWrap>{new Date(s.startedAt).toLocaleString(locale)}</Typography></TableCell>
                <TableCell><Typography variant='body2' noWrap>{sessionDuration(t as any, s.durationSeconds)}</Typography></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Panel>
  )
}

/** One compact row per node: what the VDI desktops use there, as a share of the whole node, like the DRS cluster rows. */
export function NodeRows({ nodes }: { nodes: VdiOverviewData['nodes'] }) {
  const t = useTranslations('vdi')
  const locale = useLocale()
  const num = (n: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(n)
  const share = (used: number, total: number | null) => (total ? t('overview.nodeShare', { percent: num(pct(used, total)) }) : '')

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }} data-testid='vdi-chart-nodes'>
      {nodes.map(n => (
        <Box key={`${n.connectionId}:${n.node}`} data-testid={`vdi-node-row-${n.node}`} sx={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap', px: 1.5, py: 1, border: 1, borderColor: 'divider', borderRadius: 2 }}>
          <Box sx={{ minWidth: 0, flex: '1 1 130px' }}>
            <Tooltip title={n.node}><Typography variant='subtitle2' noWrap sx={{ fontWeight: 700 }}>{n.node}</Typography></Tooltip>
            {/* None on a node that only has application servers: their load is said, not a count of desktops. */}
            {n.desktops > 0 && <Typography variant='caption' noWrap sx={{ color: 'text.secondary', display: 'block' }}>{t('overview.nodeRunning', { running: n.running, total: n.desktops })}</Typography>}
          </Box>
          <Box sx={{ flex: '1 1 150px', minWidth: 0 }}>
            <Typography variant='caption' sx={{ color: 'text.secondary' }}>{`CPU ${num(n.cpuUsed)} vCPU${n.nodeCpuTotal ? ` · ${share(n.cpuUsed, n.nodeCpuTotal)}` : ''}`}</Typography>
            <OverviewBar value={n.nodeCpuTotal ? pct(n.cpuUsed, n.nodeCpuTotal) : 0} />
          </Box>
          <Box sx={{ flex: '1 1 150px', minWidth: 0 }}>
            <Typography variant='caption' sx={{ color: 'text.secondary' }}>{`RAM ${formatBytes(n.memUsed, 1)}${n.nodeMemTotal ? ` · ${share(n.memUsed, n.nodeMemTotal)}` : ''}`}</Typography>
            <OverviewBar value={n.nodeMemTotal ? pct(n.memUsed, n.nodeMemTotal) : 0} />
          </Box>
        </Box>
      ))}
    </Box>
  )
}

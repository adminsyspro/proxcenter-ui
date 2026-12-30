'use client'

import { useRef } from 'react'

import { useTranslations } from 'next-intl'
import { Box, Typography } from '@mui/material'

import { KPICard } from '@/components/automation/site-recovery/DashboardTab'

import type { VdiOverviewData } from './types'
import { LoadChart } from './overview/LoadChart'
import { SessionsCurve, StateRing } from './overview/Charts'
import { AlertsCard, NodeRows, PoolRows, RecentSessions } from './overview/Panels'
import { alertKey, Panel, STATE_ORDER, WARNING_ALERTS } from './overview/shared'

/** Where a click on the overview leads; the pool id selects the pool of the Desktops tab. */
export type VdiOverviewTarget = 'desktops' | 'sessions' | 'realms'
export type VdiOverviewNavigate = (target: VdiOverviewTarget, poolId?: string) => void

const USERS_COLOR = { ok: 'success', near: 'warning', over: 'error' } as const

/** A KPI tile that can be clicked (and reached with the keyboard) when it leads somewhere. */
function Clickable({ id, title, onClick, children }: { id: string; title?: string; onClick?: () => void; children: React.ReactNode }) {
  return (
    <Box
      data-testid={`vdi-tile-${id}`}
      title={title}
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      onClick={onClick}
      onKeyDown={onClick ? e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick() } } : undefined}
      sx={{
        minWidth: 0, cursor: onClick ? 'pointer' : 'default', '&:hover .MuiCard-root': onClick ? { borderColor: 'primary.main' } : {}, '& .MuiCard-root': { height: '100%' },
        // The line under the figure is cut, not carried over: `title` says it whole.
        '& .MuiCardContent-root > div > div': { minWidth: 0 }, '& .MuiTypography-root': { display: 'block', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      }}
    >
      {children}
    </Box>
  )
}

/** At-a-glance state of the tenant's VDI: tiles, charts, pools and latest sessions (roadmap#285). */
export default function VdiOverview({ overview, onNavigate, onOpenSession }: { overview: VdiOverviewData; onNavigate?: VdiOverviewNavigate; onOpenSession?: (sessionId: string) => void }) {
  const t = useTranslations('vdi')
  const alertsRef = useRef<HTMLDivElement | null>(null)
  const { desktops, resources } = overview
  const totalDesktops = Object.values(desktops).reduce((a, b) => a + b, 0)
  const breakdown = STATE_ORDER.filter(s => desktops[s] > 0).map(s => `${desktops[s]} ${t(`overview.states.${s}`)}`).join(' · ')
  const go = (target: VdiOverviewTarget) => (onNavigate ? () => onNavigate(target) : undefined)
  const alertCount = overview.alerts.length
  const hasError = overview.alerts.some(a => !WARNING_ALERTS.includes(a.kind))
  const { servers } = overview
  // Its figures are the provider's.
  const licence = overview.licence?.provider ? overview.licence : null
  const appsPool = overview.pools.find(p => p.type === 'apps')
  const firstAlert = overview.alerts[0]
  const alertText = firstAlert ? t(alertKey(firstAlert, overview.pools), { name: firstAlert.name, count: firstAlert.count ?? 0 }) : t('overview.allClear')

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }} data-testid='vdi-overview'>
      {/* With five tiles, the last one fills its row until they all fit in one. */}
      <Box
        sx={{
          display: 'grid', gap: 2, gridTemplateColumns: servers ? { xs: 'repeat(2, 1fr)', lg: 'repeat(5, 1fr)' } : { xs: 'repeat(2, 1fr)', md: 'repeat(4, 1fr)' },
          ...(servers && { '& > :last-child': { gridColumn: { xs: 'span 2', lg: 'auto' } } }),
        }}
      >
        <Clickable id='desktops' title={breakdown || undefined} onClick={go('desktops')}>
          <KPICard icon='ri-computer-line' label={t('overview.desktops')} value={totalDesktops} subtitle={breakdown || undefined} color='primary' />
        </Clickable>
        {servers && (
          <Clickable id='servers' onClick={onNavigate ? () => onNavigate('desktops', appsPool?.id) : undefined}>
            <KPICard
              icon='ri-server-line' label={t('overview.servers')} value={`${servers.ready} / ${servers.total}`} color='primary'
              subtitle={[t('overview.serverSessions', { count: servers.sessions }), servers.maintenance > 0 && t('pools.serversMaintenance', { count: servers.maintenance })].filter(Boolean).join(' · ')}
            />
          </Clickable>
        )}
        <Clickable id='users' onClick={go('sessions')}>
          <KPICard
            icon='ri-user-line' label={t('overview.connected')} color={USERS_COLOR[licence?.level ?? 'ok']}
            value={licence?.licensed ? `${licence.now} / ${licence.licensed}` : licence?.now ?? overview.connected ?? 0}
            subtitle={licence ? t('overview.highest', { count: licence.highest.peak }) : t('overview.usersKnown', { count: overview.vdiUsers })}
          />
        </Clickable>
        <Clickable id='sessions' onClick={go('sessions')}>
          <KPICard icon='ri-history-line' label={t('overview.openSessions')} value={`${overview.openSessions} / ${totalDesktops}`} subtitle={t('overview.peak', { count: overview.peakSessions24h })} color='success' />
        </Clickable>
        <Clickable id='alerts' title={alertText} onClick={() => alertsRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })}>
          <KPICard
            icon='ri-alarm-warning-line'
            label={t('overview.alerts')}
            value={alertCount}
            subtitle={alertText}
            color={alertCount === 0 ? 'default' : hasError ? 'error' : 'warning'}
          />
        </Clickable>
      </Box>

      <LoadChart />

      <Box sx={{ display: 'grid', gap: 2, gridTemplateColumns: { xs: '1fr', lg: '1fr 2fr' } }}>
        <StateRing desktops={desktops} />
        <SessionsCurve points={overview.sessions24h} peak={overview.peakSessions24h} />
      </Box>

      <Box sx={{ display: 'grid', gap: 2, gridTemplateColumns: { xs: '1fr', lg: overview.portals !== null ? '2fr 1fr' : '1fr' } }}>
        {/* The node capacity is the provider's infrastructure: a tenant does not get this card (portals is null for it). */}
        {overview.portals !== null && (
          <Panel title={t('overview.nodeLoad')}>
            {overview.nodes.length > 0
              ? <NodeRows nodes={overview.nodes} />
              : <Typography variant='body2' sx={{ color: 'text.secondary' }}>{resources ? t('overview.nodesEmpty') : t('overview.resourcesUnavailable')}</Typography>}
          </Panel>
        )}
        <AlertsCard ref={alertsRef} alerts={overview.alerts} pools={overview.pools} onOpen={onNavigate ? id => onNavigate('desktops', id) : undefined} />
      </Box>

      <PoolRows pools={overview.pools} onOpen={onNavigate ? id => onNavigate('desktops', id) : undefined} />
      <RecentSessions sessions={overview.recentSessions} showPortal={overview.portals !== null} onOpen={onOpenSession} />
    </Box>
  )
}

'use client'

import { useEffect, useState } from 'react'

import { useTranslations } from 'next-intl'
import {
  Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Table, TableBody, TableCell, TableHead, TableRow, Tooltip, Typography,
} from '@mui/material'
import { useTheme } from '@mui/material/styles'

import { guestStatusColor } from '@/components/ui/glyphs'

import CopyButton from './CopyButton'
import DomainsCard from './DomainsCard'
import ListState from './ListState'
import { ROWS_SX } from './OneLine'
import TenantNetworksCard, { type TenantNetworksResult } from './TenantNetworksCard'
import PortalDialog, { type PairResult, type PortalBody } from './PortalDialog'
import { signalSx, storedSourcesNote } from './PortalFields'
import PortalSettingsDialog, { type PortalSettingsBody } from './PortalSettingsDialog'
import { formatDuration, realmLabels, type VdiBrokerState, type VdiDomainRow, type VdiList, type VdiPortalRow, type VdiRealmList, type VdiTenantNetworksRow } from './types'
import { usePaged } from './usePaged'

/** A portal calls the broker every few seconds while someone is signed in; this long without a call it is no longer active. */
const ACTIVE_WITHIN_MS = 2 * 60_000

type PortalState = { kind: 'disabled' } | { kind: 'never' } | { kind: 'active' } | { kind: 'seen'; seconds: number }

export function portalState(p: Pick<VdiPortalRow, 'enabled' | 'lastSeenAt'>, now = Date.now()): PortalState {
  if (!p.enabled) return { kind: 'disabled' }
  if (!p.lastSeenAt) return { kind: 'never' }
  const age = now - new Date(p.lastSeenAt).getTime()
  return age < ACTIVE_WITHIN_MS ? { kind: 'active' } : { kind: 'seen', seconds: age / 1000 }
}

const LISTENER_COLOR = { active: 'success', inactive: 'warning', disabled: 'default' } as const

interface Props {
  broker: VdiBrokerState | null
  portals: VdiList<VdiPortalRow>
  /** Realms of every tenant, that a portal may serve. */
  realms: VdiRealmList
  /** Resolves to the paired portal, or to an error code of the API. */
  onPair: (body: PortalBody) => Promise<PairResult>
  onSettings: (portal: VdiPortalRow, body: PortalSettingsBody) => Promise<string | null>
  onToggle: (portal: VdiPortalRow) => void
  /** Networks the provider allows each tenant. */
  tenantNetworks?: VdiList<VdiTenantNetworksRow>
  onTenantNetworks?: (tenantId: string, networks: string[]) => Promise<TenantNetworksResult>
  onRevoke: (portal: VdiPortalRow) => void
  /** The Active Directories, lent to the tenants of `tenantNetworks`. */
  domains?: VdiList<VdiDomainRow>
  domainActions?: Pick<React.ComponentProps<typeof DomainsCard>, 'onSave' | 'onTest' | 'onDelete'>
}

/** Provider tenant only (roadmap#285): the broker the portals call and the portals paired with it. */
export default function PortalsTab({ broker, portals, realms, onPair, onSettings, onToggle, onRevoke, tenantNetworks, onTenantNetworks, domains, domainActions }: Props) {
  const t = useTranslations('vdi')
  const theme = useTheme()
  const dot = theme.palette.background.paper
  const [pairOpen, setPairOpen] = useState(false)
  const [revoke, setRevoke] = useState<VdiPortalRow | null>(null)
  const [settingsId, setSettingsId] = useState<string | null>(null)
  const [host, setHost] = useState('')
  const portalRows = typeof portals === 'string' ? [] : portals
  const { rows, pager } = usePaged(portalRows, 'vdi-portals-pager')
  /** What the enabled portals but this one do to its addresses. */
  const rdpSourcesOf = (id: string | null) => {
    const others = portalRows.filter(p => p.id !== id && p.enabled)
    return { withoutRdpSources: others.filter(p => !p.rdpSources?.length).map(p => p.name), rdpSourcesOpens: others.some(p => p.rdpSources?.length) }
  }

  useEffect(() => { setHost(window.location.hostname) }, [])

  const stateText = (p: VdiPortalRow) => {
    const s = portalState(p)
    if (s.kind === 'seen') return t('portals.stateSeen', { ago: formatDuration(s.seconds) })
    return t(`portals.state${s.kind === 'disabled' ? 'Disabled' : s.kind === 'never' ? 'Never' : 'Active'}`)
  }
  const stateColor = (p: VdiPortalRow) => {
    const s = portalState(p)
    return s.kind === 'active' ? guestStatusColor('running') : s.kind === 'disabled' ? guestStatusColor('stopped') : guestStatusColor('paused')
  }

  const realmRows = typeof realms === 'string' ? [] : realms
  const realmsMissing = typeof realms === 'string' ? realms : null
  const labels = realmLabels(realmRows, portalRows.flatMap(p => p.realms))
  const realmChoices = realmRows.map(r => ({ id: r.id, label: labels.get(r.id) ?? r.name })).sort((a, b) => a.label.localeCompare(b.label))
  const realmNames = (p: VdiPortalRow) => p.realms.map(r => labels.get(r.id) ?? r.name).join(', ')

  const brokerUrl = broker?.port ? `https://${host}:${broker.port}` : null

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 3 }} data-testid='vdi-portals'>
      <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, p: 2 }} data-testid='vdi-broker-card'>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1.5 }}>
          <i className='ri-router-line' style={{ fontSize: 18, opacity: 0.8 }} />
          <Typography variant='subtitle1' sx={{ fontWeight: 600 }}>{t('portals.brokerTitle')}</Typography>
          {broker && <Chip size='small' variant='outlined' color={LISTENER_COLOR[broker.listener]} label={t(`portals.listener${broker.listener === 'active' ? 'Active' : broker.listener === 'inactive' ? 'Inactive' : 'Disabled'}`)} sx={{ ml: 1 }} />}
        </Box>
        <Box sx={{ display: 'grid', gridTemplateColumns: '180px 1fr', rowGap: 1, alignItems: 'center' }}>
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('portals.brokerUrl')}</Typography>
          <Typography variant='body2' sx={{ fontFamily: 'monospace' }} data-testid='vdi-broker-url'>{brokerUrl ?? (broker ? t('portals.brokerNotSet') : '-')}</Typography>
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('portals.fingerprint')}</Typography>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
            <Typography variant='body2' noWrap title={broker?.fingerprint} sx={{ fontFamily: 'monospace' }} data-testid='vdi-broker-fingerprint'>{broker?.fingerprint ?? '-'}</Typography>
            {broker && <CopyButton text={broker.fingerprint} label={t('portals.copy')} />}
          </Box>
        </Box>
      </Box>

      <Box>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, mb: 1 }}>
          <Typography variant='subtitle1' sx={{ fontWeight: 600 }}>{t('portals.title')}</Typography>
          <Button size='small' variant='contained' sx={{ ml: 'auto' }} startIcon={<i className='ri-link' />} onClick={() => setPairOpen(true)}>{t('portals.pair')}</Button>
        </Box>
        {typeof portals === 'string' ? <ListState state={portals} /> : portals.length === 0 ? (
          <Typography variant='body2' sx={{ py: 3, textAlign: 'center', color: 'text.secondary' }}>{t('portals.empty')}</Typography>
        ) : (
          <>
            <Table size='small' sx={ROWS_SX}>
              <TableHead>
                <TableRow>
                  <TableCell sx={{ width: '15%' }}>{t('portals.name')}</TableCell>
                  <TableCell sx={{ width: '19%' }}>{t('portals.portalId')}</TableCell>
                  <TableCell sx={{ width: '12%' }}>{t('portals.status')}</TableCell>
                  <TableCell sx={{ width: '8%' }}>{t('portals.version')}</TableCell>
                  <TableCell>{t('portals.source')}</TableCell>
                  <TableCell sx={{ width: '18%' }}>{t('portals.realms')}</TableCell>
                  <TableCell sx={{ width: 128 }} />
                </TableRow>
              </TableHead>
              <TableBody>
                {rows.map(p => {
                  const note = storedSourcesNote(t, p.allowedCidrs)
                  return (
                    <TableRow key={p.id} hover data-testid={`vdi-portal-${p.id}`}>
                      <TableCell>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                          <Box sx={{ position: 'relative', width: 16, height: 16, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                            <i className='ri-window-line' style={{ fontSize: '0.9286rem', opacity: 0.8 }} />
                            <Box data-testid={`vdi-portal-dot-${p.id}`} sx={{ position: 'absolute', bottom: -1, right: -2, width: 6, height: 6, borderRadius: '50%', bgcolor: stateColor(p), border: `1px solid ${dot}` }} />
                          </Box>
                          <Typography variant='body2' noWrap>{p.name}</Typography>
                        </Box>
                      </TableCell>
                      <TableCell>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.25, minWidth: 0 }}>
                          <Typography variant='body2' noWrap title={p.id} sx={{ fontFamily: 'monospace', fontSize: '0.75rem', minWidth: 0 }}>{p.id}</Typography>
                          <CopyButton text={p.id} label={t('portals.copyId')} />
                        </Box>
                      </TableCell>
                      <TableCell><Typography variant='body2' noWrap>{stateText(p)}</Typography></TableCell>
                      <TableCell><Typography variant='body2' noWrap>{p.lastVersion ?? '-'}</Typography></TableCell>
                      <TableCell>
                        {note
                          ? <Typography variant='body2' noWrap title={[note.text, p.allowedCidrs.join(', ')].filter(Boolean).join(' · ')} sx={signalSx(note.kind)}>{note.text}</Typography>
                          : <Typography variant='body2' noWrap title={p.allowedCidrs.join(', ')}>{p.allowedCidrs.join(', ')}</Typography>}
                      </TableCell>
                      <TableCell>
                        {p.realms.length
                          ? <Typography variant='body2' noWrap title={realmNames(p)}>{realmNames(p)}</Typography>
                          : <Typography variant='body2' noWrap title={t('portals.noRealm')} sx={signalSx('warning')}>{t('portals.noRealm')}</Typography>}
                      </TableCell>
                      <TableCell align='right' sx={{ whiteSpace: 'nowrap' }}>
                        <Tooltip title={t('portals.settings')}>
                          <IconButton size='small' aria-label={t('portals.settings')} onClick={() => setSettingsId(p.id)}><i className='ri-settings-3-line' /></IconButton>
                        </Tooltip>
                        <Tooltip title={t(p.enabled ? 'portals.disable' : 'portals.enable')}>
                          <IconButton size='small' aria-label={t(p.enabled ? 'portals.disable' : 'portals.enable')} onClick={() => onToggle(p)}>
                            <i className={p.enabled ? 'ri-pause-circle-line' : 'ri-play-circle-line'} />
                          </IconButton>
                        </Tooltip>
                        <Tooltip title={t('portals.revoke')}>
                          <IconButton size='small' aria-label={t('portals.revoke')} onClick={() => setRevoke(p)}><i className='ri-delete-bin-line' /></IconButton>
                        </Tooltip>
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
            {pager}
          </>
        )}
      </Box>

      {tenantNetworks && onTenantNetworks && <TenantNetworksCard tenants={tenantNetworks} onSave={onTenantNetworks} />}
      {domains && domainActions && (
        <DomainsCard
          domains={domains}
          tenants={Array.isArray(tenantNetworks) ? tenantNetworks.map(x => ({ id: x.tenantId, label: x.name })) : []}
          tenantsMissing={typeof tenantNetworks === 'string' ? tenantNetworks : null}
          {...domainActions}
        />
      )}

      <PortalDialog
        open={pairOpen}
        broker={broker ? { url: brokerUrl, fingerprint: broker.fingerprint } : null}
        {...rdpSourcesOf(null)}
        realms={realmChoices}
        realmsMissing={realmsMissing}
        onClose={() => setPairOpen(false)}
        onSubmit={onPair}
      />

      <PortalSettingsDialog
        portal={portalRows.find(p => p.id === settingsId) ?? null}
        {...rdpSourcesOf(settingsId)}
        realms={realmChoices}
        realmsMissing={realmsMissing}
        realmLabels={labels}
        onClose={() => setSettingsId(null)}
        onSubmit={onSettings}
      />

      <Dialog open={!!revoke} onClose={() => setRevoke(null)} maxWidth='xs' fullWidth>
        <DialogTitle>{revoke ? t('portals.revokeTitle', { name: revoke.name }) : ''}</DialogTitle>
        <DialogContent sx={{ pt: '20px !important' }}>
          <Typography variant='body2'>{t('portals.revokeConfirm')}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRevoke(null)}>{t('common.cancel')}</Button>
          <Button color='error' variant='contained' onClick={() => { if (revoke) onRevoke(revoke); setRevoke(null) }}>{t('portals.revoke')}</Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}

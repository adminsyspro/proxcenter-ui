'use client'

import { useState } from 'react'
import type { ReactNode } from 'react'

import type { useTranslations } from 'next-intl'
import { Box, Button, Card, CardContent, Chip, LinearProgress, Tooltip, Typography } from '@mui/material'

import { LogoIcon } from '@components/layout/shared/Logo'

import type { AlertSeverity, LicenseAlert, LicenseSummary, SummarySource } from '@/lib/license/summary'

import { formatAgo, formatDate, formatDateTime } from './format'

type Translate = ReturnType<typeof useTranslations>
type FactKey = 'nodes' | 'validUntil' | 'source'
type PortalSource = Extract<SummarySource, { kind: 'portal' }>
type Partner = NonNullable<PortalSource['partner']>

const SEVERITY_COLOR: Record<AlertSeverity, AlertSeverity> = { error: 'error', warning: 'warning', info: 'info' }

// The fact an alert is about takes the alert's colour, so the eye lands on
// the value that needs attention.
const FACT_OF_ALERT: Partial<Record<string, FactKey>> = {
  quota: 'nodes',
  expired: 'validUntil',
  expiring: 'validUntil',
  expiringFile: 'validUntil',
  syncFailing: 'source',
  syncFailingNoLease: 'source',
  leaseEnded: 'source',
  standIn: 'source',
}

// inline: the label sits before the value on the same line, not above it.
function Fact({ label, children, color, inline = false }: { label: string; children: ReactNode; color?: string; inline?: boolean }) {
  return (
    <Box sx={{ minWidth: 0, ...(inline && { display: 'flex', alignItems: 'baseline', gap: 1 }) }}>
      <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block', mb: inline ? 0 : 0.5, whiteSpace: 'nowrap' }}>{label}</Typography>
      <Box sx={{ color: color ? `${color}.main` : 'text.primary', minWidth: 0 }}>{children}</Box>
    </Box>
  )
}

// extra: inline content on the same text line, so it shares its baseline.
function Value({ main, sub, extra }: { main: ReactNode; sub?: ReactNode; extra?: ReactNode }) {
  return (
    <Typography variant='body1' sx={{ fontWeight: 600, color: 'inherit' }}>
      {main}
      {sub && <Typography component='span' variant='body2' sx={{ color: 'text.secondary', fontWeight: 400, ml: 0.75 }}>{sub}</Typography>}
      {extra}
    </Typography>
  )
}

function StatusPill({ summary, alerts, t }: { summary: LicenseSummary; alerts: LicenseAlert[]; t: Translate }) {
  const worst = alerts[0]

  if (worst) {
    return <Chip size='small' color={SEVERITY_COLOR[worst.severity]} label={t(`settings.licenseTab.alerts.${worst.id}.pill`)} />
  }

  if (summary.state === 'awaiting') return <Chip size='small' variant='outlined' color='info' label={t('settings.licenseTab.summary.pillAwaiting')} />

  return summary.state === 'community'
    ? <Chip size='small' variant='outlined' label={t('settings.licenseTab.summary.pillCommunity')} />
    : <Chip size='small' color='success' variant='outlined' label={t('settings.licenseTab.summary.pillActive')} />
}

// The partner's logo, then its name; a logo that fails to load leaves the name.
// Keyed by the logo url (versioned by digest): a replaced logo is tried again.
function PartnerSource({ partner, logoHeight = 20, logoMaxWidth = 96 }: { partner: Partner; logoHeight?: number; logoMaxWidth?: number }) {
  const [failed, setFailed] = useState(false)

  return (
    <Box component='span' sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75, verticalAlign: 'middle' }}>
      {partner.logoUrl && !failed && (
        <Box component='img' src={partner.logoUrl} alt={partner.name} onError={() => setFailed(true)} sx={{ height: logoHeight, maxWidth: logoMaxWidth, objectFit: 'contain', display: 'block' }} />
      )}
      {partner.name}
    </Box>
  )
}

// A licensed install delivered by a partner names it in the title, with its
// logo at a readable size; the sync state moves to the tooltip.
function PartnerTitle({ source, t, locale }: { source: PortalSource & { partner: Partner }; t: Translate; locale: string }) {
  const synced = source.lastSyncAt
    ? t('settings.licenseTab.summary.syncedAgo', { ago: formatAgo(source.lastSyncAt, locale) })
    : t('settings.licenseTab.summary.neverSynced')

  return (
    <Tooltip title={`${t('settings.licenseTab.summary.viaPortal')} · ${synced}`}>
      <Box component='span' sx={{ display: 'inline-flex', alignItems: 'center', gap: 1, ml: 1, fontWeight: 600, cursor: 'default' }}>
        <Typography component='span' variant='h6' sx={{ color: 'text.secondary', fontWeight: 400 }}>{t('settings.licenseTab.summary.viaPartner')}</Typography>
        <PartnerSource key={source.partner.logoUrl || 'none'} partner={source.partner} logoHeight={32} logoMaxWidth={160} />
      </Box>
    </Tooltip>
  )
}

// Where the license comes from: proxcenter.io (and the partner that delivers
// it), a request file, a pasted key, or an import standing in for the primary;
// a failing sync is told on the same line.
function SourceFact({ source, syncAlert, color, t, locale }: { source: SummarySource | null; syncAlert: LicenseAlert | null; color?: string; t: Translate; locale: string }) {
  return (
    <Fact
      inline
      label={t(source?.kind === 'portal' ? 'settings.licenseTab.summary.receivedFrom' : source?.kind === 'import' ? 'settings.licenseTab.summary.providedBy' : 'settings.licenseTab.summary.activatedBy')}
      color={color}
    >
      {source?.kind === 'portal' && (
        <Value
          main={source.partner ? <PartnerSource key={source.partner.logoUrl || 'none'} partner={source.partner} /> : 'proxcenter.io'}
          sub={[
            source.partner ? t('settings.licenseTab.summary.viaPortal') : null,
            source.lastSyncAt
              ? t(source.failing ? 'settings.licenseTab.summary.lastSyncAgo' : 'settings.licenseTab.summary.syncedAgo', { ago: formatAgo(source.lastSyncAt, locale) })
              : t('settings.licenseTab.summary.neverSynced'),
          ].filter(Boolean).join(' · ')}
          extra={syncAlert && (
            // A failing sync is told on the same line, details in the tooltip, not by a banner.
            <Tooltip title={[
              t('settings.licenseTab.summary.syncFailingInline', {
                since: formatDateTime(syncAlert.values.since, locale),
                failures: syncAlert.values.failures,
                next: formatDateTime(syncAlert.values.next, locale),
              }),
              syncAlert.values.until ? t('settings.licenseTab.summary.syncFailingUntil', { until: formatDate(syncAlert.values.until, locale) }) : null,
            ].filter(Boolean).join(' ')}>
              <Typography component='span' variant='body2' sx={{ color: 'warning.main', fontWeight: 400, ml: 1, cursor: 'help' }}>
                <i className='ri-error-warning-line' aria-hidden='true' style={{ fontSize: '0.8125rem', verticalAlign: '-1px', marginRight: 3 }} />
                {t('settings.licenseTab.summary.syncFailingShort', { failures: syncAlert.values.failures })}
              </Typography>
            </Tooltip>
          )}
        />
      )}
      {source?.kind === 'file' && <Value main={t('settings.licenseTab.summary.fileSource')} sub={t('settings.licenseTab.summary.fileBound')} />}
      {source?.kind === 'key' && <Value main={t('settings.licenseTab.summary.keySource')} />}
      {source?.kind === 'import' && <Value main={t('settings.licenseTab.summary.importSource')} sub={source.label} />}
    </Fact>
  )
}

interface LicenseSummaryCardProps {
  summary: LicenseSummary
  alerts: LicenseAlert[]
  t: Translate
  locale: string
  busy: boolean
  canConnect: boolean
  actions: ReactNode
  syncAlert: LicenseAlert | null
  onConnect: () => unknown
  onHaveKey: () => unknown
  onNoInternet: () => unknown
  onRenewWithFile: () => unknown
  /** The detail of the nodes counted. */
  onOpenUsage?: () => void
}

// A portal source whose partner is known: named in the card title.
const hasPartner = (source: SummarySource | null): source is PortalSource & { partner: Partner } => source?.kind === 'portal' && !!source.partner

export default function LicenseSummaryCard({ summary, alerts, t, locale, busy, canConnect, actions, syncAlert, onConnect, onHaveKey, onNoInternet, onRenewWithFile, onOpenUsage }: LicenseSummaryCardProps) {
  const community = summary.state === 'community'
  const awaiting = summary.state === 'awaiting'
  const factColor: Partial<Record<FactKey, AlertSeverity>> = {}

  for (const a of alerts) {
    const fact = FACT_OF_ALERT[a.id]

    if (fact && !factColor[fact]) factColor[fact] = SEVERITY_COLOR[a.severity]
  }

  // Only the primary license moving out changes the date shown ("valid here
  // until"); another license moving out leaves the card's expiry alone.
  if (summary.validUntil?.here && !factColor.validUntil) factColor.validUntil = 'warning'

  const { nodes, validUntil, source } = summary
  // The partner is named in the title; the source line then only comes back to
  // tell a failing sync.
  const partnerInTitle = !community && !awaiting && hasPartner(source)
  const showSourceFact = !partnerInTitle || !!syncAlert
  const nodePct = nodes && !nodes.unlimited && nodes.used !== null ? Math.min(100, Math.round((nodes.used / nodes.max) * 100)) : null

  return (
    <Card variant='outlined' sx={{ mb: 2 }}>
      <CardContent sx={{ p: 3 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
          <Box sx={{ width: 48, height: 48, borderRadius: 2, border: 1, borderColor: 'divider', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'text.primary', flexShrink: 0 }}>
            <LogoIcon size={30} />
          </Box>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography variant='h6' sx={{ fontWeight: 700, display: 'flex', alignItems: 'center', flexWrap: 'wrap' }}>
              {t(awaiting ? 'settings.licenseTab.summary.awaiting' : community ? 'settings.licenseTab.summary.community' : 'settings.licenseTab.summary.enterprise')}
              {partnerInTitle && <PartnerTitle source={source} t={t} locale={locale} />}
            </Typography>
            <Typography variant='body2' sx={{ color: 'text.secondary' }} noWrap>
              {awaiting
                ? summary.customer || t('settings.licenseTab.summary.awaitingDesc')
                : community
                ? t('settings.licenseTab.summary.communityDesc')
                : [summary.customer, summary.licenseCount > 1 ? t('settings.licenseTab.summary.licenseCount', { count: summary.licenseCount }) : null].filter(Boolean).join(' · ')}
            </Typography>
          </Box>
          {summary.nfr && <Chip size='small' variant='outlined' color='warning' label={t('settings.licenseTab.summary.nfr')} />}
          <StatusPill summary={summary} alerts={alerts} t={t} />
          {actions}
        </Box>

        {awaiting ? (
          <Box sx={{ mt: 2.5, pt: 2.5, borderTop: 1, borderColor: 'divider' }}>
            <SourceFact source={source} syncAlert={syncAlert} color={factColor.source} t={t} locale={locale} />
          </Box>
        ) : community ? (
          <>
            <Typography variant='body2' sx={{ color: 'text.secondary', mt: 2 }}>{t('settings.licenseTab.summary.communityPitch')}</Typography>
            <Box sx={{ display: 'flex', gap: 1.5, mt: 2, flexWrap: 'wrap', alignItems: 'center' }}>
              {canConnect && (
                <Button variant='contained' size='small' onClick={onConnect} disabled={busy} startIcon={<i className='ri-plug-line' />}>
                  {t('settings.licenseTab.summary.connect')}
                </Button>
              )}
              <Button variant={canConnect ? 'outlined' : 'contained'} size='small' onClick={onHaveKey} disabled={busy} startIcon={<i className='ri-key-2-line' />}>
                {t('settings.licenseTab.summary.haveKey')}
              </Button>
              <Button variant='text' size='small' color='inherit' onClick={onNoInternet} disabled={busy}>
                {t('settings.licenseTab.summary.noInternet')}
              </Button>
            </Box>
          </>
        ) : (
          <>
            <Box
              data-testid='license-nodes' onClick={onOpenUsage}
              {...(onOpenUsage && { role: 'button', tabIndex: 0, onKeyDown: (e: React.KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpenUsage() } } })}
              sx={{ mt: 2.5, pt: 2.5, borderTop: 1, borderColor: 'divider', ...(onOpenUsage && { cursor: 'pointer' }) }}
            >
              <Fact label={t(nodes?.fleet ? 'settings.licenseTab.summary.nodesFleet' : 'settings.licenseTab.summary.nodes')} color={factColor.nodes}>
                {nodes?.unlimited
                  ? <Value main={t('settings.licenseTab.summary.unlimited')} />
                  : <Value main={nodes?.used ?? '—'} sub={t('settings.licenseTab.summary.nodesOf', { max: nodes?.max ?? 0 })} />}
              </Fact>
              {nodePct !== null && (
                <LinearProgress variant='determinate' value={nodePct} color={factColor.nodes || 'primary'} sx={{ mt: 1, height: 6, borderRadius: 3, bgcolor: 'action.hover' }} />
              )}
            </Box>

            <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', justifyContent: 'space-between', columnGap: 6, rowGap: 1, mt: 2.5 }}>
              <Fact
                inline
                label={t(validUntil?.here ? 'settings.licenseTab.summary.validHereUntil' : validUntil?.next ? 'settings.licenseTab.summary.nextExpiry' : 'settings.licenseTab.summary.validUntil')}
                color={factColor.validUntil}
              >
                {validUntil ? (
                  <Value
                    main={formatDate(validUntil.date, locale, 'long')}
                    sub={[
                      validUntil.next ? validUntil.label || t(`settings.licenseTab.licenses.role${validUntil.role === 'primary' ? 'Primary' : validUntil.role === 'option' ? 'Option' : 'Import'}`) : null,
                      t('settings.licenseTab.summary.inDays', { days: validUntil.days }),
                    ].filter(Boolean).join(' · ')}
                  />
                ) : <Value main='—' />}
              </Fact>

              {showSourceFact && <SourceFact source={source} syncAlert={syncAlert} color={factColor.source} t={t} locale={locale} />}
            </Box>

            {source?.kind === 'file' && (
              <Box sx={{ display: 'flex', justifyContent: 'flex-end', mt: 2.5 }}>
                <Button variant='outlined' size='small' onClick={onRenewWithFile} disabled={busy} startIcon={<i className='ri-file-shield-2-line' />}>
                  {t('settings.licenseTab.summary.renewWithFile')}
                </Button>
              </Box>
            )}
          </>
        )}
      </CardContent>
    </Card>
  )
}

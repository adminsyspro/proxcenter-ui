'use client'

// Confirmation window of a PVE/PBS certificate (roadmap#226): one piece of
// information per line, the fingerprint to compare with what Proxmox shows,
// and what ProxCenter will accept once confirmed. Shared by the "Add/Edit
// connection" dialog (the certificate of a new address, nothing sent yet) and
// by the lock icon of the connection list (an existing connection).

import type { ReactNode } from 'react'

import { useLocale, useTranslations } from 'next-intl'
import { Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Typography } from '@mui/material'

import type { CertificateView } from '@/lib/proxmox/tlsCapture'
import type { TlsConfirmationView } from '@/lib/connections/tlsTrustService'

export type CurrentTrustView = {
  kind: 'cluster_ca' | 'certificate'
  fingerprint: string
  checkName: boolean
  confirmedBy: string | null
  confirmedAt: string | null
  anchor: CertificateView
}

export type TlsDialogState =
  | { status: 'loading' }
  | { status: 'error'; error: string }
  | { status: 'confirm'; view: TlsConfirmationView; current?: CurrentTrustView | null; changed?: boolean }
  | { status: 'verified'; current: CurrentTrustView }
  | { status: 'system' }
  | { status: 'systemAvailable' }

type Props = {
  open: boolean
  /** Connection name (existing) or address (new). */
  subject: string
  kind: 'pve' | 'pbs'
  /** A new address: nothing has reached the server yet. */
  isNew: boolean
  state: TlsDialogState
  busy?: boolean
  error?: string | null
  onConfirm: (fingerprint: string | null) => void
  onClose: () => void
}

function Line({ label, children, sub }: { label: string; children: ReactNode; sub?: ReactNode }) {
  return (
    <Box
      role='group'
      aria-label={label}
      sx={{ display: 'grid', gridTemplateColumns: '180px 1fr', columnGap: 3, py: 1, borderBottom: 1, borderColor: 'divider', alignItems: 'start' }}
    >
      <Typography variant='body2' sx={{ color: 'text.secondary' }}>{label}</Typography>
      <Box sx={{ minWidth: 0 }}>
        <Typography variant='body2' component='div' sx={{ wordBreak: 'break-all' }}>{children}</Typography>
        {sub && <Typography variant='caption' component='div' sx={{ color: 'text.secondary' }}>{sub}</Typography>}
      </Box>
    </Box>
  )
}

const Fingerprint = ({ value }: { value: string }) => (
  <Box component='span' sx={{ fontFamily: 'monospace', fontSize: 12.5 }}>{value}</Box>
)

const Ok = ({ children }: { children: ReactNode }) => (
  <Box component='span' sx={{ display: 'inline-flex', gap: 0.75, alignItems: 'center' }}>
    <Box component='i' className='ri-check-line' aria-hidden sx={{ color: 'success.main', fontSize: 16, lineHeight: 1 }} />
    {children}
  </Box>
)

function hostOf(address: string): string {
  try {
    return new URL(address).hostname.replace(/^\[|\]$/g, '')
  } catch {
    return address
  }
}

export default function TlsTrustDialog({ open, subject, kind, isNew, state, busy, error, onConfirm, onClose }: Props) {
  const t = useTranslations('connectionTls')
  const locale = useLocale()
  const date = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString(locale) : '')

  const title =
    state.status === 'confirm' && isNew ? t('titleNew', { address: subject }) : t('title', { name: subject })

  let body: ReactNode = null
  let confirmLabel: string | null = null
  let confirmFingerprint: string | null = null

  if (state.status === 'loading') {
    body = (
      <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', py: 4 }}>
        <CircularProgress size={28} />
      </Box>
    )
  } else if (state.status === 'error') {
    body = <Alert severity='error' sx={{ mt: 1 }}>{state.error}</Alert>
  } else if (state.status === 'system') {
    body = <Alert severity='success' sx={{ mt: 1 }}>{t('systemTrusted')}</Alert>
  } else if (state.status === 'systemAvailable') {
    body = <Alert severity='info' sx={{ mt: 1 }}>{t('systemAvailable')}</Alert>
    confirmLabel = t('turnOnVerification')
  } else if (state.status === 'verified') {
    const c = state.current
    body = (
      <Box sx={{ pt: 1 }}>
        <Line label={t('trusted')}>{c.kind === 'cluster_ca' ? t('trustedAuthority') : t('trustedCertificate')}</Line>
        <Line label={c.kind === 'cluster_ca' ? t('authority') : t('certificate')} sub={c.anchor.clusterId ? t('cluster', { id: c.anchor.clusterId }) : undefined}>
          {c.kind === 'cluster_ca' ? c.anchor.issuerOrganization || c.anchor.commonName : c.anchor.commonName}
        </Line>
        <Line label={t('fingerprint')}><Fingerprint value={c.fingerprint} /></Line>
        <Line label={t('validUntil')}>{date(c.anchor.validTo)}</Line>
        <Line label={t('name')}>{c.checkName ? t('nameChecked') : t('nameNotChecked')}</Line>
        {c.confirmedBy && <Line label={t('confirmed')}>{t('confirmedBy', { who: c.confirmedBy, date: date(c.confirmedAt) })}</Line>}
      </Box>
    )
  } else {
    const v = state.view
    const host = hostOf(v.address)
    const authority = v.authority
    const proxmoxPlace = kind === 'pbs' ? t('wherePbs') : authority ? t('wherePveAuthority') : t('wherePveNode')
    const intro = state.changed
      ? t('introChanged', { where: proxmoxPlace })
      : isNew
        ? t('introNew', { where: proxmoxPlace })
        : t('introExisting', { where: proxmoxPlace })

    let note: string
    let noteSeverity: 'info' | 'warning' = 'info'
    if (v.proposedKind === 'cluster_ca' && !v.nameMatches) {
      note = t('noteNameNotChecked')
      noteSeverity = 'warning'
    } else if (v.proposedKind === 'cluster_ca') {
      note = isNew && !authority ? t('noteNewCluster') : t('noteCluster')
    } else {
      note = t('noteCertificate')
    }

    confirmFingerprint = v.confirmFingerprint
    confirmLabel = isNew ? t('trustAndSave') : authority ? t('trustAuthority') : t('trustCertificate')

    body = (
      <Box sx={{ pt: 1 }}>
        <Typography variant='body2' sx={{ color: 'text.secondary', mb: 1 }}>{intro}</Typography>
        {!isNew && <Line label={t('address')}>{v.address}</Line>}
        {authority ? (
          <>
            <Line label={t('authority')} sub={authority.clusterId ? t('cluster', { id: authority.clusterId }) : undefined}>
              {authority.issuerOrganization || authority.commonName}
            </Line>
            <Line label={t('fingerprint')}><Fingerprint value={authority.fingerprint} /></Line>
            <Line label={t('validUntil')}>{date(authority.validTo)}</Line>
            <Line label={t('presented')}><Ok>{t('signedByAuthority', { name: v.presented.commonName })}</Ok></Line>
          </>
        ) : (
          <>
            <Line
              label={t('presented')}
              sub={v.presented.selfSigned ? t('selfSigned') : v.presented.pveNode ? t('pveNode') : undefined}
            >
              {v.presented.commonName}
            </Line>
            {!v.presented.selfSigned && (
              <Line label={t('issuedBy')} sub={v.presented.clusterId ? t('cluster', { id: v.presented.clusterId }) : undefined}>
                {v.presented.issuerOrganization || v.presented.issuerCommonName}
              </Line>
            )}
            <Line label={t('fingerprint')}><Fingerprint value={v.presented.fingerprint} /></Line>
            <Line label={t('validUntil')}>{date(v.presented.validTo)}</Line>
          </>
        )}
        {state.changed && v.changedFrom && <Line label={t('previous')}><Fingerprint value={v.changedFrom} /></Line>}
        <Line
          label={t('name')}
          sub={v.nameMatches ? undefined : v.proposedKind === 'cluster_ca' ? t('nameAbsentWhy') : t('nameAbsentNoEffect')}
        >
          {v.nameMatches ? (
            <Ok>{t('nameIn', { host })}</Ok>
          ) : (
            <Box component='span' sx={{ color: v.proposedKind === 'cluster_ca' ? 'warning.main' : 'text.primary' }}>{t('nameOut', { host })}</Box>
          )}
        </Line>
        {v.authorityUnreadable && <Alert severity='warning' sx={{ mt: 1.5 }}>{t('authorityUnreadable')}</Alert>}
        <Alert severity={noteSeverity} variant='outlined' sx={{ mt: 1.5 }}>{note}</Alert>
      </Box>
    )
  }

  return (
    <Dialog open={open} onClose={() => !busy && onClose()} maxWidth='sm' fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className='ri-shield-keyhole-line' style={{ fontSize: 20 }} />
        {title}
      </DialogTitle>
      <DialogContent>
        {body}
        {error && <Alert severity='error' sx={{ mt: 1.5 }}>{error}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          {confirmLabel ? (isNew ? t('cancel') : t('later')) : t('close')}
        </Button>
        {confirmLabel && (
          <Button
            variant='contained'
            disabled={busy}
            onClick={() => onConfirm(confirmFingerprint)}
            startIcon={busy ? <CircularProgress size={16} color='inherit' /> : <i className='ri-shield-check-line' />}
          >
            {confirmLabel}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  )
}

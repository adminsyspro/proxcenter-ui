'use client'
import { useEffect, useState } from 'react'
import {
  Alert, Box, Button, DialogActions, DialogContent, Divider, IconButton, MenuItem, Select, Switch, Tooltip, Typography,
} from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import K8sLoading from '@/components/k8s/K8sLoading'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import TwoFactorReauthDialog, { type ReauthCredential } from '@/components/profile/TwoFactorReauthDialog'
import type { AccessGrants, AccessLimit } from '@/lib/k8s/userAccess/plan'
import type { RelayTokenRecord } from '@/lib/k8s/relay/tokens'
import { UserAccessLimits } from './UserAccessLimits'
import { Dot, downloadText, GrantLines, ROW_SX, SECTION_SX, TTL_CHOICES } from './parts'

interface Status {
  enabled: boolean
  ttlHours: number
  retentionDays: number
  https: boolean
  twoFactor: boolean
  passwordRequired: boolean
  grants: AccessGrants
  limit: AccessLimit | null
  token: RelayTokenRecord | null
  canManage: boolean
  tokens: RelayTokenRecord[] | null
}

const RETENTION_CHOICES = [7, 30, 90, 180, 365]
const ISSUE_ERRORS = ['disabled', 'https_required', 'two_factor_required', 'reauth_failed', 'no_rights', 'limited'] as const
const SETTINGS_ERRORS = ['impersonate_forbidden', 'unreachable'] as const

const known = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === 'string' && (list as readonly string[]).includes(v)

/**
 * A user's access to a cluster through ProxCenter's kubectl relay: kubectl
 * talks to ProxCenter, which acts as the user in the cluster, its rights
 * checked at every call and every call in ProxCenter's journal. The
 * kubeconfig is asked with both factors and shown once. An administrator of
 * the cluster turns the relay on or off, sets the token lifetime and how
 * long the journal is kept, and sees every token.
 */
export function RelayAccessPanel({ clusterId, clusterName, onClose, onBusy }: Readonly<{ clusterId: string; clusterName: string; onClose: () => void; onBusy: (busy: boolean) => void }>) {
  const t = useTranslations('kubernetes.userAccess')
  const r = useTranslations('kubernetes.userAccess.relay')
  const locale = useLocale()
  const [status, setStatus] = useState<Status | null>(null)
  const [tick, setTick] = useState(0)
  const [reauth, setReauth] = useState(false)
  const [issued, setIssued] = useState<{ kubeconfig: string; expiresAt: string } | null>(null)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirmOn, setConfirmOn] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const base = `/api/v1/k8s/clusters/${clusterId}/relay`
  const when = (iso: string) => new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })

  useEffect(() => {
    let cancelled = false
    fetch(base, { cache: 'no-store' })
      .then(res => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((d: Status) => { if (!cancelled) setStatus(d) })
      .catch(() => { if (!cancelled) setError(r('error.load')) })
    return () => { cancelled = true }
  }, [base, tick, r])
  useEffect(() => { onBusy(busy) }, [busy, onBusy])
  const reload = () => setTick(n => n + 1)

  const issue = async (credential: ReauthCredential) => {
    setError(null)
    const res = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credential) }).catch(() => null)
    const body = await res?.json().catch(() => null)
    setReauth(false)
    if (res?.ok && typeof body?.kubeconfig === 'string') { setIssued({ kubeconfig: body.kubeconfig, expiresAt: body.expiresAt }); reload(); return }
    setError(r(`error.${known(ISSUE_ERRORS, body?.error) ? body.error : 'generic'}`))
  }

  const revoke = async (userId?: string) => {
    setBusy(true)
    setError(null)
    const res = await fetch(userId ? `${base}?user=${encodeURIComponent(userId)}` : base, { method: 'DELETE' }).catch(() => null)
    setBusy(false)
    if (!res?.ok) { setError(r('error.revoke')); return }
    if (!userId) setIssued(null)
    reload()
  }

  const saveSettings = async (patch: { enabled?: boolean; ttlHours?: number; retentionDays?: number }) => {
    setBusy(true)
    setError(null)
    const res = await fetch(`${base}/settings`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) }).catch(() => null)
    const body = await res?.json().catch(() => null)
    setBusy(false)
    setConfirmOn(false)
    if (!res?.ok) { setError(r(`error.${known(SETTINGS_ERRORS, body?.error) ? body.error : 'settings'}`)); return }
    if (patch.enabled === false) setIssued(null)
    reload()
  }

  const nothing = !!status && !status.grants.cluster && Object.keys(status.grants.namespaces).length === 0
  const shutOff = status?.limit === 'none'
  const canIssue = !!status?.enabled && status.https && !shutOff

  return (
    <>
      <DialogContent dividers sx={{ pt: '20px !important' }}>
        {!status && !error && <K8sLoading minHeight={160} />}
        {status && (
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2.5 }}>
            {!status.enabled && <Alert severity='info'>{status.canManage ? r('offAdmin') : r('off')}</Alert>}
            {status.enabled && !status.https && <Alert severity='warning' data-testid='relay-https'>{r('httpsRequired')}</Alert>}
            <Box>
              <Typography variant='subtitle2' sx={SECTION_SX}>{t('whatYouGet')}</Typography>
              {shutOff ? (
                <Alert severity='info' icon={<i className='ri-lock-line' />}>{t('limitedNone')}</Alert>
              ) : (
                <GrantLines grants={status.grants} />
              )}
              {status.limit === 'read' && !nothing && (
                <Box sx={{ display: 'flex', gap: 1, mt: 0.5, color: 'text.secondary' }}>
                  <i className='ri-lock-line' style={{ fontSize: 15, marginTop: 1 }} />
                  <Typography variant='caption' color='text.secondary'>{t('limitedRead')}</Typography>
                </Box>
              )}
            </Box>
            {canIssue && (
              <Box>
                <Typography variant='subtitle2' sx={SECTION_SX}>{t('kubeconfigTitle')}</Typography>
                {!status.twoFactor && <Alert severity='warning' sx={{ mb: 1 }}>{t('twoFactorRequired')}</Alert>}
                {issued ? (
                  <Alert severity='success' data-testid='relay-issued'>
                    <Typography variant='body2' sx={{ mb: 1 }}>{t('issued', { date: when(issued.expiresAt) })}</Typography>
                    <Box sx={{ display: 'flex', gap: 1 }}>
                      <Button size='small' variant='contained' startIcon={<i className='ri-download-line' />} onClick={() => downloadText(`${clusterName}-proxcenter.kubeconfig`, issued.kubeconfig)}>{t('download')}</Button>
                      <Button
                        size='small' variant='outlined' startIcon={<i className={copied ? 'ri-check-line' : 'ri-file-copy-line'} />}
                        onClick={() => { void navigator.clipboard?.writeText(issued.kubeconfig).then(() => setCopied(true)) }}
                      >
                        {copied ? t('copied') : t('copy')}
                      </Button>
                    </Box>
                    <Typography variant='caption' component='div' sx={{ mt: 1 }}>{t('shownOnce')}</Typography>
                  </Alert>
                ) : (
                  <Box sx={ROW_SX} data-testid={status.token ? 'relay-token' : undefined}>
                    <Dot on={!!status.token} />
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                      <Typography variant='body2' color={status.token ? 'text.primary' : 'text.secondary'}>
                        {status.token ? t('activeUntil', { date: when(status.token.expiresAt) }) : t('noAccess')}
                      </Typography>
                      {status.token && (
                        <Typography variant='caption' color='text.secondary' component='div'>
                          {status.token.lastUsedAt ? r('lastUsed', { date: when(status.token.lastUsedAt), ip: status.token.lastIp ?? '?' }) : r('neverUsed')}
                        </Typography>
                      )}
                    </Box>
                    {status.token && <Button size='small' color='error' disabled={busy} onClick={() => { void revoke() }}>{t('revokeMine')}</Button>}
                  </Box>
                )}
                <Box sx={{ display: 'flex', gap: 1, mt: 1, color: 'text.secondary' }}>
                  <i className='ri-information-line' style={{ fontSize: 15, marginTop: 1 }} />
                  <Typography variant='caption' color='text.secondary'>{r('how', { hours: status.ttlHours })}</Typography>
                </Box>
              </Box>
            )}

            {status.canManage && (
              <Box>
                <Divider sx={{ mb: 2 }} />
                <Typography variant='subtitle2' sx={SECTION_SX}>{t('admin.title')}</Typography>
                <Box sx={ROW_SX}>
                  <Typography variant='body2' sx={{ flex: 1 }}>{r('admin.enable')}</Typography>
                  <Switch
                    checked={status.enabled} disabled={busy}
                    onChange={e => { if (e.target.checked) setConfirmOn(true); else void saveSettings({ enabled: false }) }}
                    slotProps={{ input: { 'aria-label': r('admin.enable') } }}
                  />
                </Box>
                {confirmOn && (
                  <Alert severity='info' data-testid='relay-enable-confirm' sx={{ my: 1 }}>
                    <Typography variant='body2'>{r('admin.confirm')}</Typography>
                    <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1, mt: 1 }}>
                      <Button size='small' color='inherit' onClick={() => setConfirmOn(false)} disabled={busy}>{t('cancel')}</Button>
                      <Button
                        size='small' variant='contained' onClick={() => { void saveSettings({ enabled: true }) }} disabled={busy}
                        startIcon={busy ? <K8sSpinner size={14} /> : undefined}
                      >
                        {t('admin.confirmOn')}
                      </Button>
                    </Box>
                  </Alert>
                )}
                <Box sx={ROW_SX}>
                  <Typography variant='body2' sx={{ flex: 1 }}>{t('admin.ttl')}</Typography>
                  <Select
                    size='small' value={status.ttlHours} disabled={busy} sx={{ ...SMALL_SELECT_SX, minWidth: 120 }}
                    onChange={e => { void saveSettings({ ttlHours: Number(e.target.value) }) }} inputProps={{ 'aria-label': t('admin.ttl') }}
                  >
                    {[...new Set([...TTL_CHOICES, status.ttlHours])].sort((a, b) => a - b).map(h => <MenuItem key={h} value={h}>{t('admin.hours', { count: h })}</MenuItem>)}
                  </Select>
                </Box>
                <Box sx={ROW_SX}>
                  <Typography variant='body2' sx={{ flex: 1 }}>{r('admin.retention')}</Typography>
                  <Select
                    size='small' value={status.retentionDays} disabled={busy} sx={{ ...SMALL_SELECT_SX, minWidth: 120 }}
                    onChange={e => { void saveSettings({ retentionDays: Number(e.target.value) }) }} inputProps={{ 'aria-label': r('admin.retention') }}
                  >
                    {[...new Set([...RETENTION_CHOICES, status.retentionDays])].sort((a, b) => a - b).map(d => <MenuItem key={d} value={d}>{r('admin.days', { count: d })}</MenuItem>)}
                  </Select>
                </Box>
                <Typography variant='body2' color='text.secondary' sx={{ mt: 1.5, mb: 0.5 }}>{r('admin.tokens', { count: status.tokens?.length ?? 0 })}</Typography>
                {(status.tokens ?? []).map(tok => {
                  const detail = `${tok.lastUsedAt ? r('lastUsed', { date: when(tok.lastUsedAt), ip: tok.lastIp ?? '?' }) : r('neverUsed')} · ${t('admin.until', { date: when(tok.expiresAt) })}`
                  return (
                    <Box key={tok.id} sx={ROW_SX} data-testid='relay-token-row'>
                      <i className='ri-user-line' style={{ fontSize: 16, opacity: 0.8 }} />
                      <Box sx={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'baseline', gap: 1 }}>
                        <Typography variant='body2' noWrap sx={{ flexShrink: 0, maxWidth: '45%' }}>{tok.userEmail}</Typography>
                        <Typography variant='caption' color='text.secondary' noWrap title={detail} sx={{ minWidth: 0 }}>{detail}</Typography>
                      </Box>
                      <Tooltip title={r('admin.revoke')}>
                        <span>
                          <IconButton size='small' aria-label={r('admin.revoke')} disabled={busy} onClick={() => { void revoke(tok.userId) }}>
                            <i className='ri-forbid-line' style={{ fontSize: 17 }} />
                          </IconButton>
                        </span>
                      </Tooltip>
                    </Box>
                  )
                })}
                <UserAccessLimits base={`/api/v1/k8s/clusters/${clusterId}/user-access`} onChanged={reload} />
              </Box>
            )}
          </Box>
        )}
        {error && <Alert severity='error' sx={{ mt: 2 }} onClose={() => setError(null)}>{error}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('close')}</Button>
        {canIssue && (
          <Button
            variant='contained' disabled={busy || !status.twoFactor || nothing}
            startIcon={busy ? <K8sSpinner size={14} /> : <i className='ri-key-2-line' />}
            onClick={() => setReauth(true)}
          >
            {status.token || issued ? t('renew') : t('create')}
          </Button>
        )}
      </DialogActions>
      <TwoFactorReauthDialog
        open={reauth} onClose={() => setReauth(false)} onConfirm={issue}
        title={t('reauthTitle')} passwordRequired={status?.passwordRequired !== false}
      />
    </>
  )
}

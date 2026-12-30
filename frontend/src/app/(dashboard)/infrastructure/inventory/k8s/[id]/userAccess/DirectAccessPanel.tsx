'use client'
import { useEffect, useState } from 'react'
import {
  Alert, Box, Button, Chip, DialogActions, DialogContent, IconButton, MenuItem, Select, Switch, Tooltip, Typography,
} from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import K8sLoading from '@/components/k8s/K8sLoading'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import TwoFactorReauthDialog, { type ReauthCredential } from '@/components/profile/TwoFactorReauthDialog'
import type { AccessGrants, AccessLimit } from '@/lib/k8s/userAccess/plan'
import type { AccessRecord } from '@/lib/k8s/userAccess/service'
import { UserAccessLimits } from './UserAccessLimits'
import { CONTROL_WIDTH, Dot, downloadText, GrantLines, ROLE_CHIP_SX, ROW_SX, Section, SettingRow, TTL_CHOICES } from './parts'

interface Status {
  enabled: boolean
  ttlHours: number
  twoFactor: boolean
  passwordRequired: boolean
  grants: AccessGrants
  limit: AccessLimit | null
  access: AccessRecord | null
  canManage: boolean
  accesses: AccessRecord[] | null
}

const ISSUE_ERRORS = ['disabled', 'two_factor_required', 'reauth_failed', 'no_rights', 'limited', 'not_eligible', 'forbidden', 'unreachable'] as const

/**
 * A user's personal kubectl access to a cluster, straight to its API server:
 * what its rights give, the kubeconfig of its own (asked with both factors,
 * shown once), and taking it back. An administrator of the cluster also
 * turns the feature on or off, sets the token lifetime and sees every access.
 */
export function DirectAccessPanel({ clusterId, clusterName, onClose, onBusy }: Readonly<{ clusterId: string; clusterName: string; onClose: () => void; onBusy: (busy: boolean) => void }>) {
  const t = useTranslations('kubernetes.userAccess')
  const locale = useLocale()
  const [status, setStatus] = useState<Status | null>(null)
  const [tick, setTick] = useState(0)
  const [reauth, setReauth] = useState(false)
  const [issued, setIssued] = useState<{ kubeconfig: string; expiresAt: string } | null>(null)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirmOn, setConfirmOn] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const base = `/api/v1/k8s/clusters/${clusterId}/user-access`
  const when = (iso: string) => new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })

  useEffect(() => {
    let cancelled = false
    fetch(base, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d: Status) => { if (!cancelled) setStatus(d) })
      .catch(() => { if (!cancelled) setError(t('error.load')) })
    return () => { cancelled = true }
  }, [base, tick, t])
  const reload = () => setTick(n => n + 1)
  useEffect(() => { onBusy(busy) }, [busy, onBusy])

  const issue = async (credential: ReauthCredential) => {
    setError(null)
    const res = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credential) }).catch(() => null)
    const body = await res?.json().catch(() => null)
    setReauth(false)
    if (res?.ok && typeof body?.kubeconfig === 'string') { setIssued({ kubeconfig: body.kubeconfig, expiresAt: body.expiresAt }); reload(); return }
    setError(t(`error.${(ISSUE_ERRORS as readonly string[]).includes(body?.error) ? body.error : 'generic'}`))
  }

  const revoke = async (userId?: string) => {
    setBusy(true)
    setError(null)
    const res = await fetch(userId ? `${base}?user=${encodeURIComponent(userId)}` : base, { method: 'DELETE' }).catch(() => null)
    const body = await res?.json().catch(() => null)
    setBusy(false)
    if (!res?.ok) { setError(t('error.revoke')); return }
    if (!userId) setIssued(null)
    if (body?.pending) setError(t('error.revokePending'))
    reload()
  }

  const saveSettings = async (patch: { enabled?: boolean; ttlHours?: number }) => {
    setBusy(true)
    setError(null)
    const res = await fetch(`${base}/settings`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) }).catch(() => null)
    setBusy(false)
    setConfirmOn(false)
    if (!res?.ok) { setError(t('error.settings')); return }
    if (patch.enabled === false) setIssued(null)
    reload()
  }

  const nothing = !!status && !status.grants.cluster && Object.keys(status.grants.namespaces).length === 0
  const shutOff = status?.limit === 'none'

  return (
    <>
      <DialogContent dividers sx={{ pt: '20px !important' }}>
        {!status && !error && <K8sLoading minHeight={160} />}
        {status && (
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            {!status.enabled && <Alert severity='info'>{status.canManage ? t('offAdmin') : t('off')}</Alert>}

            <Section title={t('mine')} icon='ri-user-line'>
              <Box>
                <Typography variant='caption' component='div' sx={{ color: 'text.secondary', mb: 0.25 }}>{t('whatYouGet')}</Typography>
                {shutOff ? (
                  <Alert severity='info' icon={<i className='ri-lock-line' />} data-testid='limited-none'>{t('limitedNone')}</Alert>
                ) : (
                  <GrantLines grants={status.grants} />
                )}
                {status.limit === 'read' && !nothing && (
                  <Typography variant='caption' component='div' sx={{ color: 'text.secondary', mt: 0.5 }} data-testid='limited-read'>
                    <i className='ri-lock-line' style={{ fontSize: 13, marginRight: 4 }} />{t('limitedRead')}
                  </Typography>
                )}
              </Box>
              {status.enabled && !shutOff && (
                <>
                  {!status.twoFactor && <Alert severity='warning'>{t('twoFactorRequired')}</Alert>}
                  {issued ? (
                    <Alert severity='success' data-testid='issued'>
                      <Typography variant='body2' sx={{ mb: 1 }}>{t('issued', { date: when(issued.expiresAt) })}</Typography>
                      <Box sx={{ display: 'flex', gap: 1 }}>
                        <Button size='small' variant='contained' startIcon={<i className='ri-download-line' />} onClick={() => downloadText(`${clusterName}.kubeconfig`, issued.kubeconfig)}>{t('download')}</Button>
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
                    <SettingRow
                      label={t('kubeconfigTitle')}
                      hint={status.access ? t('activeUntil', { date: when(status.access.expiresAt) }) : t('noAccess')}
                      testId={status.access ? 'my-access' : undefined}
                    >
                      <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                        <Dot on={!!status.access} />
                        {status.access && status.access.state !== 'active' && (
                          <Chip size='small' color='warning' variant='outlined' label={t(`state.${status.access.state}`)} sx={ROLE_CHIP_SX} />
                        )}
                        {status.access && <Button size='small' color='error' disabled={busy} onClick={() => { void revoke() }}>{t('revokeMine')}</Button>}
                        <Button
                          size='small' variant='contained' disabled={busy || !status.twoFactor || nothing}
                          startIcon={busy ? <K8sSpinner size={14} /> : <i className='ri-key-2-line' />}
                          onClick={() => setReauth(true)}
                        >
                          {status.access ? t('renew') : t('create')}
                        </Button>
                      </Box>
                    </SettingRow>
                  )}
                  <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('how', { hours: status.ttlHours })}</Typography>
                </>
              )}
            </Section>

            {status.canManage && (
              <Section title={t('admin.title')} icon='ri-settings-3-line'>
                <SettingRow label={t('admin.enable')} hint={t('admin.enableHint')}>
                  <Switch
                    checked={status.enabled} disabled={busy}
                    onChange={e => { if (e.target.checked) setConfirmOn(true); else void saveSettings({ enabled: false }) }}
                    slotProps={{ input: { 'aria-label': t('admin.enable') } }}
                  />
                </SettingRow>
                {confirmOn && (
                  <Alert severity='warning' data-testid='enable-warning'>
                    <Typography variant='body2'>{t('admin.warning')}</Typography>
                    <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1, mt: 1 }}>
                      <Button size='small' color='inherit' onClick={() => setConfirmOn(false)} disabled={busy}>{t('cancel')}</Button>
                      <Button size='small' color='warning' variant='contained' onClick={() => { void saveSettings({ enabled: true }) }} disabled={busy}>{t('admin.confirmOn')}</Button>
                    </Box>
                  </Alert>
                )}
                <SettingRow label={t('admin.ttl')} hint={t('admin.ttlHint')}>
                  <Select
                    size='small' value={status.ttlHours} disabled={busy} sx={{ ...SMALL_SELECT_SX, width: CONTROL_WIDTH }}
                    onChange={e => { void saveSettings({ ttlHours: Number(e.target.value) }) }} inputProps={{ 'aria-label': t('admin.ttl') }}
                  >
                    {[...new Set([...TTL_CHOICES, status.ttlHours])].sort((a, b) => a - b).map(h => <MenuItem key={h} value={h}>{t('admin.hours', { count: h })}</MenuItem>)}
                  </Select>
                </SettingRow>
                <Box>
                  <Typography variant='body2' sx={{ mb: 0.5 }}>{t('admin.accesses', { count: status.accesses?.length ?? 0 })}</Typography>
                  {(status.accesses ?? []).map(a => {
                    const scope = a.grants.cluster ? t(`level.cluster.${a.grants.cluster}`) : t('admin.namespaces', { list: Object.keys(a.grants.namespaces).join(', ') })
                    const detail = `${scope} · ${t('admin.until', { date: when(a.expiresAt) })}`
                    return (
                      <Box key={a.userId} sx={ROW_SX} data-testid='access-row'>
                        <i className='ri-user-line' style={{ fontSize: 16, opacity: 0.8 }} />
                        <Typography variant='body2' noWrap sx={{ flexShrink: 0, maxWidth: '45%' }}>{a.userEmail}</Typography>
                        <Typography variant='caption' noWrap title={detail} sx={{ color: 'text.secondary', flex: 1, minWidth: 0 }}>{detail}</Typography>
                        {a.state !== 'active' && <Chip size='small' color='warning' variant='outlined' label={t(`state.${a.state}`)} sx={ROLE_CHIP_SX} />}
                        <Tooltip title={t('admin.revoke')}>
                          <span>
                            <IconButton size='small' aria-label={t('admin.revoke')} disabled={busy} onClick={() => { void revoke(a.userId) }}>
                              <i className='ri-forbid-line' style={{ fontSize: 17 }} />
                            </IconButton>
                          </span>
                        </Tooltip>
                      </Box>
                    )
                  })}
                </Box>
              </Section>
            )}

            {status.canManage && (
              <Section title={t('limits.title')} icon='ri-lock-line'>
                <UserAccessLimits base={base} onChanged={reload} />
              </Section>
            )}
          </Box>
        )}
        {error && <Alert severity='error' sx={{ mt: 2 }} onClose={() => setError(null)}>{error}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('close')}</Button>
      </DialogActions>
      <TwoFactorReauthDialog
        open={reauth} onClose={() => setReauth(false)} onConfirm={issue}
        title={t('reauthTitle')} passwordRequired={status?.passwordRequired !== false}
      />
    </>
  )
}

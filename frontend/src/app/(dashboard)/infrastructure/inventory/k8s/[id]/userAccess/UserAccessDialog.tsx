'use client'
import { useEffect, useState } from 'react'
import {
  Alert, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, Divider, IconButton, MenuItem, Select, Switch,
  Tooltip, Typography,
} from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import K8sLoading from '@/components/k8s/K8sLoading'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import TwoFactorReauthDialog, { type ReauthCredential } from '@/components/profile/TwoFactorReauthDialog'
import type { AccessGrants } from '@/lib/k8s/userAccess/plan'
import type { AccessRecord } from '@/lib/k8s/userAccess/service'

interface Status {
  enabled: boolean
  ttlHours: number
  twoFactor: boolean
  passwordRequired: boolean
  grants: AccessGrants
  access: AccessRecord | null
  canManage: boolean
  accesses: AccessRecord[] | null
}

const TTL_CHOICES = [1, 2, 4, 8, 12, 24]
const ISSUE_ERRORS = ['disabled', 'two_factor_required', 'reauth_failed', 'no_rights', 'not_eligible', 'forbidden', 'unreachable'] as const

/** What grants give, one line each: the whole cluster first, then each namespace. */
function GrantLines({ grants }: { grants: AccessGrants }) {
  const t = useTranslations('kubernetes.userAccess')
  const namespaces = Object.entries(grants.namespaces)
  if (!grants.cluster && namespaces.length === 0) return <Typography variant='body2' color='text.secondary'>{t('noRights')}</Typography>
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.25 }} data-testid='access-grants'>
      {grants.cluster && <Typography variant='body2'>{t(`level.cluster.${grants.cluster}`)}</Typography>}
      {namespaces.map(([ns, role]) => (
        <Typography key={ns} variant='body2'>{t(`level.namespace.${role}`, { namespace: ns })}</Typography>
      ))}
    </Box>
  )
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/yaml' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  URL.revokeObjectURL(url)
}

/**
 * A user's personal kubectl access to a cluster: what its rights give, the
 * kubeconfig of its own (asked with both factors, shown once), and taking it
 * back. An administrator of the cluster also turns the feature on or off,
 * sets the token lifetime and sees every access.
 */
export function UserAccessDialog({ clusterId, clusterName, onClose }: { clusterId: string; clusterName: string; onClose: () => void }) {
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

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth='sm' fullWidth>
      <DialogTitle>{t('title', { name: clusterName })}</DialogTitle>
      <DialogContent>
        {!status && !error && <K8sLoading minHeight={160} />}
        {status && (
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
            {!status.enabled && <Alert severity='info'>{status.canManage ? t('offAdmin') : t('off')}</Alert>}
            <Box>
              <Typography variant='subtitle2' sx={{ mb: 0.5 }}>{t('whatYouGet')}</Typography>
              <GrantLines grants={status.grants} />
            </Box>
            {status.enabled && !status.twoFactor && <Alert severity='warning'>{t('twoFactorRequired')}</Alert>}
            {status.access && !issued && (
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }} data-testid='my-access'>
                <Typography variant='body2' sx={{ flex: 1 }}>{t('activeUntil', { date: when(status.access.expiresAt) })}</Typography>
                <Button size='small' color='error' variant='outlined' disabled={busy} onClick={() => { void revoke() }}>{t('revokeMine')}</Button>
              </Box>
            )}
            {issued && (
              <Alert severity='success' data-testid='issued'>
                <Typography variant='body2' sx={{ mb: 1 }}>{t('issued', { date: when(issued.expiresAt) })}</Typography>
                <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
                  <Button size='small' variant='contained' startIcon={<i className='ri-download-line' />} onClick={() => download(`${clusterName}.kubeconfig`, issued.kubeconfig)}>{t('download')}</Button>
                  <Button
                    size='small' variant='outlined' startIcon={<i className={copied ? 'ri-check-line' : 'ri-file-copy-line'} />}
                    onClick={() => { void navigator.clipboard?.writeText(issued.kubeconfig).then(() => setCopied(true)) }}
                  >
                    {copied ? t('copied') : t('copy')}
                  </Button>
                </Box>
                <Typography variant='caption' component='div' sx={{ mt: 1 }}>{t('shownOnce')}</Typography>
              </Alert>
            )}
            {status.enabled && !issued && (
              <Typography variant='caption' color='text.secondary'>{t('how', { hours: status.ttlHours })}</Typography>
            )}

            {status.canManage && (
              <>
                <Divider />
                <Typography variant='subtitle2'>{t('admin.title')}</Typography>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <Typography variant='body2' sx={{ flex: 1 }}>{t('admin.enable')}</Typography>
                  <Switch
                    checked={status.enabled} disabled={busy}
                    onChange={e => { if (e.target.checked) setConfirmOn(true); else void saveSettings({ enabled: false }) }}
                    slotProps={{ input: { 'aria-label': t('admin.enable') } }}
                  />
                </Box>
                {confirmOn && (
                  <Alert severity='warning' data-testid='enable-warning'>
                    <Typography variant='body2'>{t('admin.warning')}</Typography>
                    <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1, mt: 1 }}>
                      <Button size='small' color='inherit' onClick={() => setConfirmOn(false)} disabled={busy}>{t('cancel')}</Button>
                      <Button size='small' color='warning' variant='contained' onClick={() => { void saveSettings({ enabled: true }) }} disabled={busy}>{t('admin.confirmOn')}</Button>
                    </Box>
                  </Alert>
                )}
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <Typography variant='body2' sx={{ flex: 1 }}>{t('admin.ttl')}</Typography>
                  <Select
                    size='small' value={status.ttlHours} disabled={busy} sx={{ ...SMALL_SELECT_SX, minWidth: 120 }}
                    onChange={e => { void saveSettings({ ttlHours: Number(e.target.value) }) }} inputProps={{ 'aria-label': t('admin.ttl') }}
                  >
                    {[...new Set([...TTL_CHOICES, status.ttlHours])].sort((a, b) => a - b).map(h => <MenuItem key={h} value={h}>{t('admin.hours', { count: h })}</MenuItem>)}
                  </Select>
                </Box>
                <Typography variant='body2' color='text.secondary'>{t('admin.accesses', { count: status.accesses?.length ?? 0 })}</Typography>
                {(status.accesses ?? []).map(a => (
                  <Box key={a.userId} sx={{ display: 'flex', alignItems: 'center', gap: 1 }} data-testid='access-row'>
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                      <Typography variant='body2' noWrap>{a.userEmail}</Typography>
                      <Typography variant='caption' color='text.secondary' component='div'>
                        {a.grants.cluster ? t(`level.cluster.${a.grants.cluster}`) : t('admin.namespaces', { list: Object.keys(a.grants.namespaces).join(', ') })}
                        {' · '}{t('admin.until', { date: when(a.expiresAt) })}
                      </Typography>
                    </Box>
                    {a.state !== 'active' && <Chip size='small' color='warning' variant='outlined' label={t(`state.${a.state}`)} sx={{ height: 20, fontSize: '0.72rem' }} />}
                    <Tooltip title={t('admin.revoke')}>
                      <span>
                        <IconButton size='small' aria-label={t('admin.revoke')} disabled={busy} onClick={() => { void revoke(a.userId) }}>
                          <i className='ri-forbid-line' style={{ fontSize: 17 }} />
                        </IconButton>
                      </span>
                    </Tooltip>
                  </Box>
                ))}
              </>
            )}
          </Box>
        )}
        {error && <Alert severity='error' sx={{ mt: 1.5 }} onClose={() => setError(null)}>{error}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('close')}</Button>
        {status?.enabled && (
          <Button
            variant='contained' disabled={busy || !status.twoFactor || nothing}
            startIcon={busy ? <K8sSpinner size={14} /> : <i className='ri-key-2-line' />}
            onClick={() => setReauth(true)}
          >
            {status.access || issued ? t('renew') : t('create')}
          </Button>
        )}
      </DialogActions>
      <TwoFactorReauthDialog
        open={reauth} onClose={() => setReauth(false)} onConfirm={issue}
        title={t('reauthTitle')} passwordRequired={status?.passwordRequired !== false}
      />
    </Dialog>
  )
}

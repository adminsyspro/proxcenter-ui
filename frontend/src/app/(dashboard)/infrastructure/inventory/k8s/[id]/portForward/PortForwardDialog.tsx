'use client'
import { useEffect, useState } from 'react'
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, MenuItem, Select, TextField, Typography } from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import K8sLoading from '@/components/k8s/K8sLoading'
import { isLocalPort, portForwardCommand, relayKubeconfigFileName, suggestLocalPort, type ForwardablePort, type ForwardKind } from '@/lib/k8s/portForward'
import { CopyButton } from '../drawer/CopyButton'
import { CONTROL_WIDTH, Dot, SettingRow } from '../userAccess/parts'

/** What the dialog reads of the caller's relay access (GET /relay). */
interface RelayStatus {
  enabled: boolean
  https: boolean
  token: { expiresAt: string } | null
}

const portLabel = (p: ForwardablePort) => (p.name ? `${p.port} (${p.name})` : String(p.port))

/**
 * Reaching a port of a pod or of a Service from one's workstation: the
 * `kubectl port-forward` command, ready to copy, for the kubeconfig of
 * ProxCenter's kubectl relay. Nothing is opened here: kubectl carries the
 * port through the relay, which acts as the user, lists the session and
 * audits it.
 */
export function PortForwardDialog({ clusterId, clusterName, kind, namespace, name, ports, onClose, onOpenUserAccess }: Readonly<{
  clusterId: string
  clusterName: string
  kind: ForwardKind
  namespace: string
  name: string
  /** The TCP ports of the resource, at least one. */
  ports: ForwardablePort[]
  onClose: () => void
  /** Opens the kubectl access of the cluster, where the kubeconfig is issued (this dialog closes). */
  onOpenUserAccess: () => void
}>) {
  const t = useTranslations('kubernetes.portAccess')
  const tAccess = useTranslations('kubernetes.userAccess')
  const locale = useLocale()
  const [status, setStatus] = useState<RelayStatus | null>(null)
  const [failed, setFailed] = useState(false)
  const [remote, setRemote] = useState(ports[0].port)
  // The local port follows the port chosen until the user types one.
  const [typed, setTyped] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false

    fetch(`/api/v1/k8s/clusters/${clusterId}/relay`, { cache: 'no-store' })
      .then(res => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((d: RelayStatus) => { if (!cancelled) setStatus(d) })
      .catch(() => { if (!cancelled) setFailed(true) })

    return () => { cancelled = true }
  }, [clusterId])

  const local = typed ?? String(suggestLocalPort(remote))
  const localValid = isLocalPort(local)
  const command = localValid
    ? portForwardCommand({ kubeconfigFile: relayKubeconfigFileName(clusterName), namespace, kind, name, localPort: Number(local), remotePort: remote })
    : null
  const kubeconfigHint = status?.token
    ? tAccess('activeUntil', { date: new Date(status.token.expiresAt).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) })
    : t('kubeconfigNone')

  return (
    <Dialog open onClose={onClose} maxWidth='sm' fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className='ri-plug-line' style={{ fontSize: 20 }} />
        <Box component='span' sx={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>{t('title', { name })}</Box>
        <IconButton size='small' onClick={onClose} aria-label={tAccess('close')}><i className='ri-close-line' /></IconButton>
      </DialogTitle>
      <DialogContent dividers sx={{ pt: '20px !important' }}>
        {!status && !failed && <K8sLoading minHeight={160} />}
        {failed && <Alert severity='error'>{tAccess('relay.error.load')}</Alert>}
        {status && (
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
            {!status.enabled && <Alert severity='warning'>{tAccess('relay.off')}</Alert>}
            {status.enabled && !status.https && <Alert severity='warning'>{tAccess('relay.httpsRequired')}</Alert>}

            <SettingRow label={t('remotePort', { kind })}>
              {ports.length > 1 ? (
                <Select
                  size='small' value={remote} sx={{ ...SMALL_SELECT_SX, width: CONTROL_WIDTH }}
                  onChange={e => setRemote(Number(e.target.value))} inputProps={{ 'aria-label': t('remotePort', { kind }) }}
                  renderValue={value => portLabel(ports.find(p => p.port === value) ?? { port: Number(value), name: '' })}
                >
                  {ports.map(p => <MenuItem key={p.port} value={p.port}>{portLabel(p)}</MenuItem>)}
                </Select>
              ) : (
                <Typography variant='body2' sx={{ fontFamily: 'monospace' }}>{portLabel(ports[0])}</Typography>
              )}
            </SettingRow>

            <SettingRow label={t('localPort')} hint={localValid ? t('localPortHint', { port: local }) : undefined}>
              <TextField
                size='small' name='localPort' value={local} error={!localValid} sx={{ width: CONTROL_WIDTH }}
                onChange={e => setTyped(e.target.value.trim())}
                slotProps={{ htmlInput: { 'aria-label': t('localPort'), inputMode: 'numeric', maxLength: 5 } }}
              />
            </SettingRow>
            {!localValid && <Typography variant='caption' role='alert' sx={{ color: 'error.main', mt: -1 }}>{t('localPortInvalid')}</Typography>}

            {command && (
              <Box>
                <Typography variant='body2' sx={{ mb: 0.5 }}>{t('command')}</Typography>
                <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.5, border: 1, borderColor: 'divider', borderRadius: 1, bgcolor: 'action.hover', px: 1.25, py: 1 }}>
                  {/* A span, not a code element: the command sits in its own frame, without the page's inline-code tint. */}
                  <Box component='span' data-testid='pf-command' sx={{ flex: 1, minWidth: 0, fontFamily: 'monospace', fontSize: '0.8rem', color: 'text.primary', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                    {command}
                  </Box>
                  <CopyButton value={command} label={t('copyCommand')} />
                </Box>
              </Box>
            )}

            <SettingRow label={t('kubeconfig')} hint={kubeconfigHint} testId='pf-kubeconfig'>
              <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                <Dot on={!!status.token} />
                <Button size='small' variant='outlined' startIcon={<i className='ri-key-2-line' />} onClick={() => { onClose(); onOpenUserAccess() }}>
                  {t('kubeconfigGet')}
                </Button>
              </Box>
            </SettingRow>

            <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('how')}</Typography>
          </Box>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{tAccess('close')}</Button>
      </DialogActions>
    </Dialog>
  )
}

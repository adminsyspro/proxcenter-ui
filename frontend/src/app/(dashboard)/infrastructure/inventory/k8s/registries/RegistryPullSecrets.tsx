'use client'

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import {
  Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogContentText, DialogTitle, IconButton,
  Stack, Table, TableBody, TableCell, TableHead, TableRow, Tooltip, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import type { RegistryPublic } from '@/lib/k8s/registries/types'
import type { PullSecretRow } from '@/lib/k8s/registries/pullSecrets'
import type { ClusterScan } from '@/lib/k8s/registries/usage'
import { useTooltipSlotProps } from '@/lib/ui/tooltipSlotProps'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { formatChecked } from '../ClusterCard'
import { canWritePullSecret, errorKey } from './registryUi'

type Listing = { items: PullSecretRow[]; clusters: ClusterScan[] }

const ROWS_SX = { '& td, & th': { py: 0.5 } } as const

/** A cell's text in body2, as the repository names of the table above. */
function Text({ children }: { children: ReactNode }) {
  return <Typography variant='body2' component='span'>{children}</Typography>
}

const rowKey = (r: PullSecretRow) => `${r.clusterId}/${r.namespace}/${r.name}`

/**
 * The image pull secrets ProxCenter wrote for a registry, read from the
 * clusters when the registry is opened: where each is, the service accounts
 * listing it, whether it holds the registry's current credentials. With
 * k8s.manage, a secret can be written again with them, or removed.
 */
export default function RegistryPullSecrets({ registry, canManage }: { registry: RegistryPublic; canManage: boolean }) {
  const t = useTranslations('kubernetes.registries.pullSecrets')
  const tr = useTranslations('kubernetes.registries')
  const tooltipSlotProps = useTooltipSlotProps()
  const [listing, setListing] = useState<Listing | null>(null)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ severity: 'success' | 'error'; text: string } | null>(null)
  const [removing, setRemoving] = useState<PullSecretRow | null>(null)

  const load = useCallback(async () => {
    const res = await fetch(`/api/v1/k8s/registries/${registry.id}/pull-secrets`, { cache: 'no-store' }).catch(() => null)
    const body = res?.ok ? await res.json().catch(() => null) : null
    if (body && Array.isArray(body.items)) {
      setListing(body as Listing)
      setFailed(false)
    } else setFailed(true)
  }, [registry.id])

  useEffect(() => { void load() }, [load])

  const rewrite = async (row: PullSecretRow) => {
    setBusy(rowKey(row))
    setNotice(null)
    const res = await fetch(`/api/v1/k8s/clusters/${row.clusterId}/pull-secrets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ registryId: registry.id, namespace: row.namespace, name: row.name }),
    }).catch(() => null)
    const body = await res?.json().catch(() => null)
    if (res?.ok) setNotice({ severity: 'success', text: t('rewritten', { name: row.name, namespace: row.namespace }) })
    else setNotice({ severity: 'error', text: tr(`errors.${errorKey(body?.error)}`) })
    await load()
    setBusy(null)
  }

  const remove = async (row: PullSecretRow) => {
    setBusy(rowKey(row))
    setNotice(null)
    const q = new URLSearchParams({ namespace: row.namespace, name: row.name })
    const res = await fetch(`/api/v1/k8s/clusters/${row.clusterId}/pull-secrets?${q}`, { method: 'DELETE' }).catch(() => null)
    const body = await res?.json().catch(() => null)
    setRemoving(null)
    if (res?.ok) setNotice({ severity: 'success', text: t('removed', { name: row.name, namespace: row.namespace }) })
    else setNotice({ severity: 'error', text: tr(`errors.${errorKey(body?.error)}`) })
    await load()
    setBusy(null)
  }

  const unread = listing?.clusters.filter(c => !c.ok).map(c => c.clusterName) ?? []
  const partial = listing?.clusters.some(c => c.truncated) ?? false
  const writable = canWritePullSecret(registry)

  // The repositories above already show the expanded registry loading: a second spinner, under a count of 0 not yet read, says nothing.
  if (!listing && !failed) return null

  return (
    <Box data-testid='registry-pull-secrets' sx={{ mt: 2 }}>
      <Stack direction='row' spacing={1} sx={{ alignItems: 'center', mb: 0.5 }}>
        <i className='ri-key-2-line' style={{ fontSize: 16, opacity: 0.75 }} aria-hidden />
        <Typography variant='subtitle2' component='h4' sx={{ fontWeight: 600 }}>
          {t('title', { count: listing?.items.length ?? 0 })}
        </Typography>
      </Stack>
      {failed && <Alert severity='warning'>{t('readError')}</Alert>}
      {listing && listing.items.length === 0 && (
        <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('none')}</Typography>
      )}
      {listing && listing.items.length > 0 && (
        <Table size='small' sx={ROWS_SX}>
          <TableHead>
            <TableRow>
              <TableCell>{t('cluster')}</TableCell>
              <TableCell>{t('namespace')}</TableCell>
              <TableCell>{t('name')}</TableCell>
              <TableCell>{t('serviceAccounts')}</TableCell>
              <TableCell>{t('credentials')}</TableCell>
              <TableCell>{t('age')}</TableCell>
              {canManage && <TableCell align='right' />}
            </TableRow>
          </TableHead>
          <TableBody>
            {listing.items.map(row => {
              const key = rowKey(row)
              return (
                <TableRow key={key} data-testid='pull-secret-row'>
                  <TableCell><Text>{row.clusterName}</Text></TableCell>
                  <TableCell><Text>{row.namespace}</Text></TableCell>
                  <TableCell><Text>{row.name}</Text></TableCell>
                  <TableCell><Text>{row.serviceAccounts.length ? row.serviceAccounts.join(', ') : '—'}</Text></TableCell>
                  <TableCell>
                    <Tooltip title={row.current ? '' : t('staleHint')} slotProps={tooltipSlotProps}>
                      <Stack direction='row' sx={{ alignItems: 'center' }} spacing={0.75} data-testid='pull-secret-state' data-current={row.current}>
                        <Box aria-hidden sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: row.current ? 'success.main' : 'warning.main' }} />
                        <Typography variant='body2' component='span' sx={{ color: row.current ? 'success.main' : 'warning.main' }}>{t(row.current ? 'current' : 'stale')}</Typography>
                      </Stack>
                    </Tooltip>
                  </TableCell>
                  <TableCell><Text>{formatChecked(row.createdAt)}</Text></TableCell>
                  {canManage && (
                    <TableCell align='right' sx={{ whiteSpace: 'nowrap' }}>
                      {/* Only an outdated secret has something to update: a current one would be written as it is. */}
                      {!row.current && (
                        <Tooltip title={writable ? t('rewrite') : tr('actions.pullSecretNoCredentials')} slotProps={tooltipSlotProps}>
                          <span>
                            <IconButton size='small' aria-label={t('rewrite')} disabled={!writable || busy !== null} onClick={() => { void rewrite(row) }}>
                              {busy === key ? <K8sSpinner size={14} /> : <i className='ri-refresh-line' style={{ fontSize: 16 }} />}
                            </IconButton>
                          </span>
                        </Tooltip>
                      )}
                      <Tooltip title={t('remove')} slotProps={tooltipSlotProps}>
                        <span>
                          <IconButton size='small' color='error' aria-label={t('remove')} disabled={busy !== null} onClick={() => setRemoving(row)}>
                            <i className='ri-delete-bin-line' style={{ fontSize: 16 }} />
                          </IconButton>
                        </span>
                      </Tooltip>
                    </TableCell>
                  )}
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      )}
      {unread.length > 0 && <Typography variant='caption' component='div' sx={{ color: 'warning.main', mt: 0.5 }}>{t('unread', { clusters: unread.join(', ') })}</Typography>}
      {partial && <Typography variant='caption' component='div' sx={{ color: 'text.secondary', mt: 0.5 }}>{t('partial')}</Typography>}
      {notice && <Alert severity={notice.severity} sx={{ mt: 1 }} onClose={() => setNotice(null)}>{notice.text}</Alert>}

      <Dialog open={!!removing} onClose={() => { if (busy === null) setRemoving(null) }} maxWidth='xs' fullWidth>
        <DialogTitle>{t('removeTitle')}</DialogTitle>
        <DialogContent>
          {removing && (
            <DialogContentText>
              {t('removeConfirm', { name: removing.name, namespace: removing.namespace, cluster: removing.clusterName })}
            </DialogContentText>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRemoving(null)} disabled={busy !== null}>{t('cancel')}</Button>
          <Button
            color='error' variant='contained' disabled={busy !== null} onClick={() => { if (removing) void remove(removing) }}
            startIcon={busy !== null ? <K8sSpinner size={16} /> : undefined}
          >
            {t('remove')}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}

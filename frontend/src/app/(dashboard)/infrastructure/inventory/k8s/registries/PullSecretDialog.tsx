'use client'

import { useEffect, useState } from 'react'
import {
  Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, Select, Stack, TextField, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import type { RegistryPublic } from '@/lib/k8s/registries/types'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import { errorKey, suggestedSecretName } from './registryUi'

const LABEL_WIDTH = 170

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, minHeight: 40 }}>
      <Typography variant='body2' sx={{ width: LABEL_WIDTH, flexShrink: 0 }}>{label}</Typography>
      <Box sx={{ flex: 1, minWidth: 0 }}>{children}</Box>
    </Box>
  )
}

type Props = {
  open: boolean
  registry: RegistryPublic | null
  clusters: { id: string; name: string }[]
  onClose: () => void
}

type Result = { created: boolean; serviceAccountUpdated: boolean }

/** The namespace chosen if the cluster has it, else default, else the first one. */
export function pickNamespace(namespaces: string[] | null, choice: string): string {
  if (!namespaces?.length) return ''
  if (namespaces.includes(choice)) return choice
  return namespaces.includes('default') ? 'default' : namespaces[0]
}

/**
 * Writes an image pull secret for the registry into a namespace of a cluster,
 * and adds it to a service account. The dialog is the confirmation: it says
 * what will be written where before the button does it.
 */
export default function PullSecretDialog({ open, registry, clusters, onClose }: Props) {
  const t = useTranslations('kubernetes.registries.pullSecret')
  const tr = useTranslations('kubernetes.registries')
  // Mounted each time it opens (keyed by the registry): it starts from the props
  // and never resets on a later render of the dashboard.
  const [clusterId, setClusterId] = useState(() => clusters[0]?.id ?? '')
  const [loaded, setLoaded] = useState<{ clusterId: string; names: string[] } | null>(null)
  const [namespaceChoice, setNamespace] = useState('')
  const [name, setName] = useState(() => suggestedSecretName(registry?.name ?? ''))
  const [serviceAccount, setServiceAccount] = useState('default')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<Result | null>(null)

  // The namespaces of the chosen cluster; null while they are read.
  const namespaces = loaded?.clusterId === clusterId ? loaded.names : null
  const namespace = pickNamespace(namespaces, namespaceChoice)

  useEffect(() => {
    if (!clusterId) return
    let live = true
    fetch(`/api/v1/k8s/clusters/${clusterId}/resources?kind=namespace`, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(body => {
        if (live) setLoaded({ clusterId, names: (body?.items ?? []).map((i: { name: string }) => i.name) })
      })
      .catch(() => { if (live) setLoaded({ clusterId, names: [] }) })
    return () => { live = false }
  }, [clusterId])

  const clusterName = clusters.find(c => c.id === clusterId)?.name ?? ''
  const ready = !!registry && !!clusterId && !!namespace && /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/.test(name)

  const write = async () => {
    if (!registry) return
    setBusy(true)
    setError(null)
    const res = await fetch(`/api/v1/k8s/clusters/${clusterId}/pull-secrets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ registryId: registry.id, namespace, name, serviceAccount: serviceAccount.trim() || undefined }),
    }).catch(() => null)
    const body = await res?.json().catch(() => null)
    setBusy(false)
    if (res?.ok && body) {
      setResult(body as Result)
      return
    }
    setError(errorKey(body?.error))
  }

  return (
    <Dialog open={open} onClose={() => { if (!busy) onClose() }} maxWidth='sm' fullWidth>
      <DialogTitle>{t('title', { registry: registry?.name ?? '' })}</DialogTitle>
      <DialogContent>
        <Stack spacing={1} sx={{ pt: 1 }}>
          <Row label={t('cluster')}>
            <Select
              size='small' fullWidth value={clusterId} onChange={e => { setClusterId(String(e.target.value)); setNamespace('') }} disabled={busy || !!result}
              sx={SMALL_SELECT_SX} inputProps={{ 'aria-label': t('cluster') }}
            >
              {clusters.map(c => <MenuItem key={c.id} value={c.id}>{c.name}</MenuItem>)}
            </Select>
          </Row>
          <Row label={t('namespace')}>
            <Select
              size='small' fullWidth value={namespace} onChange={e => setNamespace(String(e.target.value))}
              disabled={busy || !!result || !namespaces?.length} sx={SMALL_SELECT_SX} inputProps={{ 'aria-label': t('namespace') }}
              renderValue={v => (namespaces === null ? <CircularProgress size={14} /> : v)}
              displayEmpty
            >
              {(namespaces ?? []).map(n => <MenuItem key={n} value={n}>{n}</MenuItem>)}
            </Select>
          </Row>
          <Row label={t('name')}>
            <TextField
              size='small' fullWidth value={name} onChange={e => setName(e.target.value.trim())} disabled={busy || !!result}
              slotProps={{ htmlInput: { 'aria-label': t('name') } }}
            />
          </Row>
          <Row label={t('serviceAccount')}>
            <TextField
              size='small' fullWidth value={serviceAccount} onChange={e => setServiceAccount(e.target.value)} disabled={busy || !!result}
              placeholder={t('serviceAccountNone')} slotProps={{ htmlInput: { 'aria-label': t('serviceAccount') } }}
            />
          </Row>
          {!result && namespace && (
            <Typography variant='body2' color='text.secondary' sx={{ pt: 0.5 }}>
              {serviceAccount.trim()
                ? t('confirmWithAccount', { name, namespace, cluster: clusterName, account: serviceAccount.trim() })
                : t('confirm', { name, namespace, cluster: clusterName })}
            </Typography>
          )}
          {result && (
            <Alert severity='success'>
              {t(result.created ? 'created' : 'replaced', { name, namespace })}
              {result.serviceAccountUpdated ? ` ${t('accountUpdated', { account: serviceAccount.trim() })}` : ''}
            </Alert>
          )}
          {error && <Alert severity='error'>{tr(`errors.${error}`)}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{result ? t('close') : t('cancel')}</Button>
        {!result && (
          <Button
            variant='contained' onClick={() => { void write() }} disabled={busy || !ready}
            startIcon={busy ? <CircularProgress size={16} color='inherit' /> : undefined}
          >
            {t('write')}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  )
}

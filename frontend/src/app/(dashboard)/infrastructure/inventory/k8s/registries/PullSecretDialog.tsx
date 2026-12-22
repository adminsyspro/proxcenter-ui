'use client'

import { useEffect, useState } from 'react'
import {
  Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, Select, Stack, TextField, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import type { RegistryPublic } from '@/lib/k8s/registries/types'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import { FormRow, ICONS, IconLabel } from './FormRow'
import { canWritePullSecret, errorKey, suggestedSecretName } from './registryUi'
import K8sSpinner from '@/components/k8s/K8sSpinner'

type Props = {
  open: boolean
  /** The registry the dialog was opened from; null: the user picks one of `registries`. */
  registry: RegistryPublic | null
  /** The tenant's registries, offered when no registry is given (the dialog opened from a cluster). */
  registries?: RegistryPublic[]
  clusters: { id: string; name: string }[]
  /** The namespace first chosen, when the cluster has it. */
  initialNamespace?: string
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
export default function PullSecretDialog({ open, registry, registries, clusters, initialNamespace, onClose }: Props) {
  const t = useTranslations('kubernetes.registries.pullSecret')
  const tr = useTranslations('kubernetes.registries')
  // Mounted each time it opens (keyed by the registry): it starts from the props
  // and never resets on a later render of the dashboard.
  const usable = (registries ?? []).filter(canWritePullSecret)
  const [registryId, setRegistryId] = useState(() => registry?.id ?? usable[0]?.id ?? '')
  const current = registry ?? usable.find(r => r.id === registryId) ?? null
  const [clusterId, setClusterId] = useState(() => clusters[0]?.id ?? '')
  const [loaded, setLoaded] = useState<{ clusterId: string; names: string[] } | null>(null)
  const [namespaceChoice, setNamespace] = useState(initialNamespace ?? '')
  const [name, setName] = useState(() => suggestedSecretName(current?.name ?? ''))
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
  const ready = !!current && !!clusterId && !!namespace && /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/.test(name)

  // Another registry: its suggested name replaces the previous suggestion, never a typed one.
  const pickRegistry = (id: string) => {
    const next = usable.find(r => r.id === id)
    if (name === suggestedSecretName(current?.name ?? '') && next) setName(suggestedSecretName(next.name))
    setRegistryId(id)
  }

  const write = async () => {
    if (!current) return
    setBusy(true)
    setError(null)
    const res = await fetch(`/api/v1/k8s/clusters/${clusterId}/pull-secrets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ registryId: current.id, namespace, name, serviceAccount: serviceAccount.trim() || undefined }),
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
      <DialogTitle>{registry ? t('title', { registry: registry.name }) : t('titleCluster', { cluster: clusterName })}</DialogTitle>
      <DialogContent>
        <Stack spacing={1} sx={{ pt: 1 }}>
          {!registry && usable.length === 0 && <Alert severity='info'>{t('noRegistry')}</Alert>}
          {!registry && usable.length > 0 && (
            <FormRow icon={ICONS.repository} label={t('registry')}>
              <Select
                size='small' fullWidth value={registryId} onChange={e => pickRegistry(String(e.target.value))} disabled={busy || !!result}
                sx={SMALL_SELECT_SX} inputProps={{ 'aria-label': t('registry') }}
              >
                {usable.map(r => <MenuItem key={r.id} value={r.id}><IconLabel icon={ICONS.repository} label={`${r.name} · ${r.registryHost}`} /></MenuItem>)}
              </Select>
            </FormRow>
          )}
          <FormRow icon={ICONS.cluster} label={t('cluster')}>
            <Select
              size='small' fullWidth value={clusterId} onChange={e => { setClusterId(String(e.target.value)); setNamespace('') }} disabled={busy || !!result}
              sx={SMALL_SELECT_SX} inputProps={{ 'aria-label': t('cluster') }}
            >
              {clusters.map(c => <MenuItem key={c.id} value={c.id}><IconLabel icon={ICONS.cluster} label={c.name} /></MenuItem>)}
            </Select>
          </FormRow>
          <FormRow icon={ICONS.k8sNamespace} label={t('namespace')}>
            <Select
              size='small' fullWidth value={namespace} onChange={e => setNamespace(String(e.target.value))}
              disabled={busy || !!result || !namespaces?.length} sx={SMALL_SELECT_SX} inputProps={{ 'aria-label': t('namespace') }}
              renderValue={v => (namespaces === null ? <K8sSpinner size={14} /> : <IconLabel icon={ICONS.k8sNamespace} label={String(v)} />)}
              displayEmpty
            >
              {(namespaces ?? []).map(n => <MenuItem key={n} value={n}><IconLabel icon={ICONS.k8sNamespace} label={n} /></MenuItem>)}
            </Select>
          </FormRow>
          <FormRow icon={ICONS.pullSecret} label={t('name')}>
            <TextField
              size='small' fullWidth value={name} onChange={e => setName(e.target.value.trim())} disabled={busy || !!result}
              slotProps={{ htmlInput: { 'aria-label': t('name') } }}
            />
          </FormRow>
          <FormRow icon={ICONS.serviceAccount} label={t('serviceAccount')}>
            <TextField
              size='small' fullWidth value={serviceAccount} onChange={e => setServiceAccount(e.target.value)} disabled={busy || !!result}
              placeholder={t('serviceAccountNone')} slotProps={{ htmlInput: { 'aria-label': t('serviceAccount') } }}
            />
          </FormRow>
          {current?.username && (
            <Typography variant='body2' data-testid='pull-secret-credentials' sx={{ color: 'text.secondary', pt: 0.5 }}>
              {t('credentials', { username: current.username })}
            </Typography>
          )}
          {!result && namespace && current && (
            <Typography variant='body2' sx={{ color: 'text.secondary', pt: 0.5 }}>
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
            startIcon={busy ? <K8sSpinner size={16} /> : undefined}
          >
            {t('write')}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  )
}

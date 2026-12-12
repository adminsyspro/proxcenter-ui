'use client'
import { useState } from 'react'
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, TextField, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import type { NamespaceState } from '@/lib/k8s/namespaces/spec'
import { contentParts } from './contents'

const ERRORS = ['protected', 'forbidden', 'not_found', 'unreachable'] as const

/** Deletes a namespace and all it holds, once its name is typed again. */
export function NamespaceDeleteDialog({ clusterId, ns, onClose, onDeleted }: {
  clusterId: string
  ns: NamespaceState
  onClose: () => void
  onDeleted: () => void
}) {
  const t = useTranslations('kubernetes.namespaces')
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const parts = ns.contents ? contentParts(ns.contents).map(p => t(`content.${p.key}`, { count: p.count })) : []

  const run = async () => {
    setBusy(true)
    setError(null)
    const res = await fetch(`/api/v1/k8s/clusters/${clusterId}/namespaces/${encodeURIComponent(ns.name)}`, { method: 'DELETE' }).catch(() => null)
    const body = await res?.json().catch(() => null)
    setBusy(false)
    if (res?.ok) { onDeleted(); return }
    setError(t(`delete.error.${(ERRORS as readonly string[]).includes(body?.error) ? body.error : 'generic'}`))
  }

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth='xs' fullWidth>
      <DialogTitle>{t('delete.title', { name: ns.name })}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
          <Typography variant='body2' data-testid='ns-delete-contents'>
            {parts.length ? t('delete.contents', { list: parts.join(', ') }) : ns.contents ? t('delete.empty') : t('delete.unknown')}
          </Typography>
          {ns.brick && <Alert severity='warning'>{t('managed.brick', { brick: ns.brick })}</Alert>}
          {ns.helmReleases.length > 0 && <Alert severity='warning'>{t('managed.helm', { releases: ns.helmReleases.join(', ') })}</Alert>}
          {ns.gitops && <Alert severity='warning'>{t(`managed.${ns.gitops}`)}</Alert>}
          <TextField
            size='small' fullWidth autoFocus label={t('delete.typeName', { name: ns.name })} value={typed} onChange={e => setTyped(e.target.value)}
            slotProps={{ htmlInput: { 'aria-label': t('delete.typeName', { name: ns.name }) } }}
          />
          {error && <Alert severity='error'>{error}</Alert>}
        </Box>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('form.cancel')}</Button>
        <Button
          color='error' variant='contained' onClick={() => { void run() }} disabled={busy || typed !== ns.name}
          startIcon={busy ? <K8sSpinner size={14} /> : <i className='ri-delete-bin-line' />}
        >
          {t('delete.confirm')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}

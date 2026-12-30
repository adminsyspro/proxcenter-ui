'use client'

import { useState } from 'react'
import {
  Alert, Box, Button, Card, Collapse, Dialog, DialogActions, DialogContent, DialogContentText, DialogTitle,
  IconButton, Stack, Tooltip, Typography,
} from '@mui/material'
import { useTooltipSlotProps } from '@/lib/ui/tooltipSlotProps'
import { useTranslations } from 'next-intl'
import type { RegistryPublic } from '@/lib/k8s/registries/types'
import { formatChecked } from '../ClusterCard'
import RegistryDialog from './RegistryDialog'
import PullSecretDialog from './PullSecretDialog'
import RegistryRepositories from './RegistryRepositories'
import RegistryPullSecrets from './RegistryPullSecrets'
import { KIND_ICON, canWritePullSecret, errorKey } from './registryUi'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import K8sLoading from '@/components/k8s/K8sLoading'

function checkColor(ok: boolean | null): string {
  if (ok === true) return '#4caf50'
  if (ok === false) return '#f44336'
  return '#9e9e9e'
}

type Props = {
  registries: RegistryPublic[] | null
  clusters: { id: string; name: string }[]
  canManage: boolean
  /** The dashboard's add button opens the dialog through these. */
  addOpen: boolean
  onAdd: () => void
  onAddClose: () => void
  onChanged: () => void
}

/** The tenant's container registries: one row each, its repositories under the chevron. */
export default function RegistriesPanel({ registries, clusters, canManage, addOpen, onAdd, onAddClose, onChanged }: Props) {
  const t = useTranslations('kubernetes.registries')
  const tooltipSlotProps = useTooltipSlotProps()
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [editing, setEditing] = useState<RegistryPublic | null>(null)
  const [deleting, setDeleting] = useState<RegistryPublic | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [pullFor, setPullFor] = useState<RegistryPublic | null>(null)
  const [checking, setChecking] = useState<Set<string>>(new Set())

  const pullSecretHint = (r: RegistryPublic) => {
    if (!canWritePullSecret(r)) return t('actions.pullSecretNoCredentials')
    if (clusters.length === 0) return t('actions.pullSecretNoCluster')
    return t('actions.pullSecret')
  }

  const toggle = (id: string) => setExpanded(s => {
    const n = new Set(s)
    if (n.has(id)) n.delete(id)
    else n.add(id)
    return n
  })

  const check = async (id: string) => {
    setChecking(s => new Set(s).add(id))
    await fetch(`/api/v1/k8s/registries/${id}/check`, { method: 'POST' }).catch(() => null)
    setChecking(s => {
      const n = new Set(s)
      n.delete(id)
      return n
    })
    onChanged()
  }

  const remove = async () => {
    if (!deleting) return
    setDeleteBusy(true)
    setDeleteError(null)
    const res = await fetch(`/api/v1/k8s/registries/${deleting.id}`, { method: 'DELETE' }).catch(() => null)
    setDeleteBusy(false)
    if (res?.ok) {
      setDeleting(null)
      onChanged()
      return
    }
    setDeleteError(t('errors.generic'))
  }

  const dialogOpen = addOpen || !!editing
  const closeDialog = () => {
    setEditing(null)
    onAddClose()
  }

  return (
    <Box>
      {registries === null && <K8sLoading />}
      {registries?.length === 0 && (
        <Stack spacing={1.5} sx={{ alignItems: 'center', py: 6, textAlign: 'center' }}>
          <i className='ri-archive-stack-line' style={{ fontSize: 48, opacity: 0.5 }} />
          <Typography sx={{ color: 'text.secondary' }}>{t('empty')}</Typography>
          {canManage && (
            <Button variant='contained' startIcon={<i className='ri-add-line' />} onClick={onAdd}>{t('add')}</Button>
          )}
        </Stack>
      )}
      {!!registries?.length && (
        <Stack spacing={1.5}>
          {registries.map(r => {
            const open = expanded.has(r.id)
            const target = [r.registryHost, r.namespace].filter(Boolean).join('/')
            const checked = formatChecked(r.lastCheckAt)
            return (
              <Card key={r.id} variant='outlined'>
                <Stack direction='row' spacing={1.5} sx={{ alignItems: 'center', px: 2, py: 1.25, cursor: 'pointer' }} onClick={() => toggle(r.id)}>
                  <i className={open ? 'ri-arrow-down-s-line' : 'ri-arrow-right-s-line'} style={{ fontSize: 18, opacity: 0.6 }} />
                  {/* Brand marks are not square (Docker is wider): a fixed box keeps the names aligned. */}
                  <Box sx={{ position: 'relative', width: 22, height: 18, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <i className={KIND_ICON[r.kind]} style={{ fontSize: 16, display: 'block' }} />
                    <Box
                      sx={{
                        position: 'absolute', bottom: -1, right: -1, width: 8, height: 8, borderRadius: '50%',
                        bgcolor: checkColor(r.lastCheckOk), border: '1.5px solid', borderColor: 'background.paper',
                      }}
                    />
                  </Box>
                  <Typography variant='subtitle1' sx={{ fontWeight: 600, flexShrink: 0 }} noWrap>{r.name}</Typography>
                  <Typography variant='body2' noWrap sx={{ color: 'text.secondary', flex: 1, minWidth: 40 }}>{target}</Typography>
                  {r.lastCheckOk === false && r.lastCheckError && (
                    <Tooltip title={t(`errors.${errorKey(r.lastCheckError)}`)} arrow slotProps={tooltipSlotProps}>
                      <Box
                        component='i' className='ri-error-warning-fill' role='img' aria-label={t(`errors.${errorKey(r.lastCheckError)}`)}
                        sx={{ fontSize: 18, color: 'error.main', flexShrink: 0, cursor: 'help' }}
                      />
                    </Tooltip>
                  )}
                  <Typography variant='caption' sx={{ color: 'text.secondary', flexShrink: 0 }}>{t(`kinds.${r.kind}`)}</Typography>
                  {checked && <Typography variant='caption' sx={{ color: 'text.secondary', flexShrink: 0 }}>{checked}</Typography>}
                  {canManage && (
                    <Stack direction='row' spacing={0.25} sx={{ flexShrink: 0 }} onClick={e => e.stopPropagation()}>
                      <IconButton size='small' onClick={() => { void check(r.id) }} disabled={checking.has(r.id)} title={t('actions.check')} aria-label={t('actions.check')}>
                        {checking.has(r.id) ? <K8sSpinner size={14} /> : <i className='ri-refresh-line' style={{ fontSize: 16 }} />}
                      </IconButton>
                      {/* The span keeps the tooltip on a disabled button: it says why the key is grey. */}
                      <Tooltip title={pullSecretHint(r)} slotProps={tooltipSlotProps}>
                        <span>
                          <IconButton
                            size='small' onClick={() => setPullFor(r)} disabled={!canWritePullSecret(r) || clusters.length === 0}
                            aria-label={t('actions.pullSecret')}
                          >
                            <i className='ri-key-2-line' style={{ fontSize: 16 }} />
                          </IconButton>
                        </span>
                      </Tooltip>
                      <IconButton size='small' onClick={() => setEditing(r)} title={t('actions.edit')} aria-label={t('actions.edit')}>
                        <i className='ri-pencil-line' style={{ fontSize: 16 }} />
                      </IconButton>
                      <IconButton size='small' color='error' onClick={() => { setDeleteError(null); setDeleting(r) }} title={t('actions.delete')} aria-label={t('actions.delete')}>
                        <i className='ri-delete-bin-line' style={{ fontSize: 16 }} />
                      </IconButton>
                    </Stack>
                  )}
                </Stack>
                <Collapse in={open} unmountOnExit>
                  <Box sx={{ px: 2, pb: 2, pt: 0.5, borderTop: '1px solid', borderColor: 'divider' }}>
                    <RegistryRepositories registry={r} />
                    <RegistryPullSecrets registry={r} canManage={canManage} />
                  </Box>
                </Collapse>
              </Card>
            )
          })}
        </Stack>
      )}

      {canManage && (
        <>
          {dialogOpen && (
            <RegistryDialog
              key={editing?.id ?? 'new'}
              open
              editing={editing}
              onClose={closeDialog}
              onSaved={() => { closeDialog(); onChanged() }}
            />
          )}
          {pullFor && <PullSecretDialog key={pullFor.id} open registry={pullFor} clusters={clusters} onClose={() => setPullFor(null)} />}
          <Dialog open={!!deleting} onClose={() => { if (!deleteBusy) setDeleting(null) }} maxWidth='xs' fullWidth>
            <DialogTitle>{t('delete.title')}</DialogTitle>
            <DialogContent>
              <DialogContentText>{t('delete.confirm', { name: deleting?.name ?? '' })}</DialogContentText>
              {deleteError && <Alert severity='error' sx={{ mt: 1.5 }}>{deleteError}</Alert>}
            </DialogContent>
            <DialogActions>
              <Button onClick={() => setDeleting(null)} disabled={deleteBusy}>{t('dialog.cancel')}</Button>
              <Button
                color='error' variant='contained' onClick={() => { void remove() }} disabled={deleteBusy}
                startIcon={deleteBusy ? <K8sSpinner size={16} /> : undefined}
              >
                {t('actions.delete')}
              </Button>
            </DialogActions>
          </Dialog>
        </>
      )}
    </Box>
  )
}

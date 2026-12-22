'use client'
import { useState } from 'react'
import {
  Alert, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, MenuItem, Paper, Select, Tooltip, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import K8sLoading from '@/components/k8s/K8sLoading'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { isProtectedNamespace } from '@/lib/k8s/namespaces/spec'
import type { ProjectSummary } from '@/lib/k8s/projects/spec'
import { ProjectDialog } from './ProjectDialog'
import { ProjectMembersDialog } from './ProjectMembersDialog'
import { MemberExposureDialog } from './MemberExposureDialog'
import type { ProjectsState } from './useProjects'

/** The projects view's icon, in the explorer's navigation. */
export const PROJECTS_ICON = 'ri-folders-line'

const NAMESPACE_ERRORS = ['in_other_project', 'protected', 'forbidden', 'not_found', 'project_not_found'] as const

/** One line of a project's quota, or "no quota". */
function quotaText(t: ReturnType<typeof useTranslations>, p: ProjectSummary): string {
  if (!p.quota) return t('noQuota')
  return t('quota', { cpu: p.quota.cpu ?? '-', memory: p.quota.memory ?? '-', pods: p.quota.pods ?? '-' })
}

/**
 * The projects of a cluster. An administrator of the cluster creates, changes
 * and deletes them, puts namespaces in them and takes them out; one who
 * manages roles also manages their members. A project member sees its own.
 */
export function ProjectsView({ clusterId, state, namespaces, canAdmin, canAssign, onOpenNamespace }: {
  clusterId: string
  state: ProjectsState
  /** The cluster's namespaces, to offer the free ones. */
  namespaces: string[]
  canAdmin: boolean
  canAssign: boolean
  onOpenNamespace: (ns: string) => void
}) {
  const t = useTranslations('kubernetes.projects')
  const [editing, setEditing] = useState<ProjectSummary | 'new' | null>(null)
  const [members, setMembers] = useState<ProjectSummary | null>(null)
  const [deleting, setDeleting] = useState<ProjectSummary | null>(null)
  const [adding, setAdding] = useState<ProjectSummary | null>(null)
  const [exposureOpen, setExposureOpen] = useState(false)
  const [pick, setPick] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Namespaces whose isolation the cluster refused, after the last change.
  const [refused, setRefused] = useState<string[]>([])
  const { projects, loading } = state

  const inProjects = new Set(projects.flatMap(p => p.namespaces))
  const free = namespaces.filter(ns => !inProjects.has(ns) && !isProtectedNamespace(ns))

  const call = async (url: string, method: 'POST' | 'DELETE', body?: unknown) => {
    setBusy(true)
    setError(null)
    const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }).catch(() => null)
    const answer = await res?.json().catch(() => null)
    setBusy(false)
    if (res?.ok) {
      setRefused(Array.isArray(answer?.networkErrors) ? answer.networkErrors.map((e: { namespace: string }) => e.namespace) : [])
      state.reload()
      return true
    }
    setError(t(`error.${(NAMESPACE_ERRORS as readonly string[]).includes(answer?.error) ? answer.error : 'generic'}`))
    return false
  }

  const base = `/api/v1/k8s/clusters/${clusterId}/projects`

  if (loading && projects.length === 0) return <K8sLoading minHeight={240} />

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }} data-testid='projects-view'>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <Typography variant='body2' sx={{ color: 'text.secondary', flex: 1 }}>{canAdmin ? t('intro') : t('introMember')}</Typography>
        {/* A setting changed once in a while: an icon with its tooltip, not one more labelled button in the bar. */}
        {canAdmin && state.memberExposure && (
          <Tooltip title={t('exposure.button')}>
            <IconButton size='small' aria-label={t('exposure.button')} onClick={() => setExposureOpen(true)}><i className='ri-settings-3-line' style={{ fontSize: 18 }} /></IconButton>
          </Tooltip>
        )}
        {canAdmin && (
          <Button size='small' variant='outlined' startIcon={<i className='ri-add-line' />} onClick={() => setEditing('new')}>{t('create')}</Button>
        )}
      </Box>
      {error && <Alert severity='error' onClose={() => setError(null)}>{error}</Alert>}
      {refused.length > 0 && <Alert severity='warning' onClose={() => setRefused([])}>{t('isolation.refused', { namespaces: refused.join(', ') })}</Alert>}
      {state.error && <Alert severity='error'>{t('error.load')}</Alert>}
      {!state.error && projects.length === 0 && (
        <Paper variant='outlined' sx={{ p: 3, textAlign: 'center' }}>
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>{canAdmin ? t('empty') : t('emptyMember')}</Typography>
        </Paper>
      )}
      {projects.map(p => (
        <Paper key={p.id} variant='outlined' sx={{ p: 2 }} data-testid={`project-${p.name}`}>
          <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1 }}>
            <i className='ri-folders-line' style={{ fontSize: 20, marginTop: 2, opacity: 0.8 }} />
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <Typography variant='subtitle1' sx={{ fontWeight: 600, lineHeight: 1.3 }}>{p.name}</Typography>
                {p.networkIsolation && (
                  <Tooltip title={t('isolation.help')}>
                    <Chip size='small' variant='outlined' label={t('isolation.badge')} icon={<i className='ri-shield-flash-line' style={{ fontSize: 13 }} />} sx={{ height: 20, '& .MuiChip-label': { px: 0.75, fontSize: '0.7rem' } }} />
                  </Tooltip>
                )}
              </Box>
              {p.description && <Typography variant='body2' sx={{ color: 'text.secondary' }}>{p.description}</Typography>}
              <Typography variant='caption' component='div' sx={{ color: 'text.secondary', mt: 0.25 }}>
                {quotaText(t, p)}{p.members !== null ? ` · ${t('memberCount', { count: p.members })}` : ''}
              </Typography>
            </Box>
            {canAssign && (
              <Tooltip title={t('manageMembers')}>
                <IconButton size='small' aria-label={t('manageMembers')} onClick={() => setMembers(p)}><i className='ri-team-line' style={{ fontSize: 18 }} /></IconButton>
              </Tooltip>
            )}
            {canAdmin && (
              <Tooltip title={t('edit')}>
                <IconButton size='small' aria-label={t('edit')} onClick={() => setEditing(p)}><i className='ri-edit-line' style={{ fontSize: 18 }} /></IconButton>
              </Tooltip>
            )}
            {canAdmin && (
              <Tooltip title={t('delete')}>
                <IconButton size='small' aria-label={t('delete')} onClick={() => setDeleting(p)}><i className='ri-delete-bin-line' style={{ fontSize: 18 }} /></IconButton>
              </Tooltip>
            )}
          </Box>
          <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75, mt: 1.5, alignItems: 'center' }}>
            {p.namespaces.length === 0 && <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('noNamespace')}</Typography>}
            {p.namespaces.map(ns => (
              <Chip
                key={ns} size='small' variant='outlined' label={ns}
                icon={<i className='ri-stack-line' style={{ fontSize: 14 }} />}
                onClick={() => onOpenNamespace(ns)}
                {...(canAdmin ? { onDelete: () => { void call(`${base}/${encodeURIComponent(p.id)}/namespaces`, 'DELETE', { namespace: ns }) } } : {})}
                disabled={busy}
              />
            ))}
            {canAdmin && (
              <Button size='small' startIcon={<i className='ri-add-line' />} onClick={() => { setPick(''); setAdding(p) }} disabled={busy}>{t('addNamespace')}</Button>
            )}
          </Box>
        </Paper>
      ))}

      {editing && (
        <ProjectDialog
          clusterId={clusterId} initial={editing === 'new' ? undefined : editing}
          onClose={() => setEditing(null)} onSaved={errs => { setEditing(null); setRefused(errs); state.reload() }}
        />
      )}
      {exposureOpen && state.memberExposure && (
        <MemberExposureDialog clusterId={clusterId} value={state.memberExposure} policy={state.exposurePolicy ?? 'off'} onClose={() => setExposureOpen(false)} onSaved={() => { setExposureOpen(false); state.reload() }} />
      )}
      {members && <ProjectMembersDialog project={members} onClose={() => setMembers(null)} onChanged={state.reload} />}
      {adding && (
        <Dialog open onClose={busy ? undefined : () => setAdding(null)} maxWidth='xs' fullWidth>
          <DialogTitle>{t('addNamespaceTitle', { name: adding.name })}</DialogTitle>
          <DialogContent>
            {free.length === 0 ? (
              <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('noFreeNamespace')}</Typography>
            ) : (
              <Select size='small' fullWidth displayEmpty value={pick} onChange={e => setPick(e.target.value)} sx={{ ...SMALL_SELECT_SX, mt: 1 }} inputProps={{ 'aria-label': t('namespace') }}>
                <MenuItem value='' disabled>{t('namespace')}</MenuItem>
                {free.map(ns => <MenuItem key={ns} value={ns}>{ns}</MenuItem>)}
              </Select>
            )}
            <Typography variant='caption' component='div' sx={{ color: 'text.secondary', mt: 1 }}>{t('addNamespaceHelp')}</Typography>
            {adding.networkIsolation && <Typography variant='caption' component='div' sx={{ color: 'text.secondary', mt: 0.5 }}>{t('isolation.addNamespace')}</Typography>}
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setAdding(null)} disabled={busy}>{t('cancel')}</Button>
            <Button
              variant='contained' disabled={busy || !pick}
              startIcon={busy ? <K8sSpinner size={14} /> : <i className='ri-add-line' />}
              onClick={() => { void call(`${base}/${encodeURIComponent(adding.id)}/namespaces`, 'POST', { namespace: pick }).then(ok => { if (ok) setAdding(null) }) }}
            >
              {t('add')}
            </Button>
          </DialogActions>
        </Dialog>
      )}
      {deleting && (
        <Dialog open onClose={busy ? undefined : () => setDeleting(null)} maxWidth='xs' fullWidth>
          <DialogTitle>{t('deleteTitle', { name: deleting.name })}</DialogTitle>
          <DialogContent>
            <Typography variant='body2'>{t('deleteBody', { count: deleting.namespaces.length })}</Typography>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setDeleting(null)} disabled={busy}>{t('cancel')}</Button>
            <Button
              variant='contained' color='error' disabled={busy}
              startIcon={busy ? <K8sSpinner size={14} /> : <i className='ri-delete-bin-line' />}
              onClick={() => { void call(`${base}/${encodeURIComponent(deleting.id)}`, 'DELETE').then(ok => { if (ok) setDeleting(null) }) }}
            >
              {t('deleteConfirm')}
            </Button>
          </DialogActions>
        </Dialog>
      )}
    </Box>
  )
}

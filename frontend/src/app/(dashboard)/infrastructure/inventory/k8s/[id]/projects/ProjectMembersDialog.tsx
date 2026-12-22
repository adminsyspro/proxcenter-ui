'use client'
import { useEffect, useState } from 'react'
import {
  Alert, Autocomplete, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, List, ListItem,
  ListItemText, MenuItem, Select, TextField, Tooltip, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import K8sLoading from '@/components/k8s/K8sLoading'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { K8S_PROJECT_ROLES, type K8sProjectRole } from '@/lib/k8s/projects/roles'
import type { ProjectSummary } from '@/lib/k8s/projects/spec'

interface Member { id: string; user: { id: string; email: string; name: string | null }; role: { id: string; name: string } }
interface UserOption { id: string; email: string; name: string | null }

/**
 * The members of a project: the assignments of a project role scoped to it.
 * Adding one writes an assignment, removing one deletes it; the RBAC page
 * lists them too.
 */
export function ProjectMembersDialog({ project, onClose, onChanged }: {
  project: ProjectSummary
  onClose: () => void
  onChanged: () => void
}) {
  const t = useTranslations('kubernetes.projects.members')
  const [members, setMembers] = useState<Member[] | null>(null)
  const [users, setUsers] = useState<UserOption[]>([])
  const [user, setUser] = useState<UserOption | null>(null)
  const [role, setRole] = useState<K8sProjectRole>('role_k8s_project_member')
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const load = () => setTick(n => n + 1)

  useEffect(() => {
    let cancelled = false
    fetch('/api/v1/rbac/assignments', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then(data => {
        if (cancelled) return
        const rows = (data?.data ?? []) as Array<Member & { scope_type: string; scope_target: string | null }>
        setMembers(rows.filter(a => a.scope_type === 'k8s_project' && a.scope_target === project.id))
      })
      .catch(() => { if (!cancelled) { setMembers([]); setError(t('error.load')) } })
    return () => { cancelled = true }
  }, [project.id, t, tick])
  useEffect(() => {
    fetch('/api/v1/users', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(d => setUsers(((d?.data ?? []) as UserOption[]).map(u => ({ id: u.id, email: u.email, name: u.name ?? null }))))
      .catch(() => setUsers([]))
  }, [])

  const add = async () => {
    if (!user) return
    setBusy(true)
    setError(null)
    const res = await fetch('/api/v1/rbac/assignments', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: user.id, role_id: role, scope_type: 'k8s_project', scope_target: project.id }),
    }).catch(() => null)
    const answer = await res?.json().catch(() => null)
    setBusy(false)
    if (!res?.ok) { setError(answer?.error ? String(answer.error) : t('error.add')); return }
    setUser(null)
    load()
    onChanged()
  }

  const remove = async (id: string) => {
    setBusy(true)
    setError(null)
    const res = await fetch(`/api/v1/rbac/assignments/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => null)
    setBusy(false)
    setConfirming(null)
    if (!res?.ok) { setError(t('error.remove')); return }
    load()
    onChanged()
  }

  const taken = new Set((members ?? []).map(m => `${m.user.id}:${m.role.id}`))

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth='sm' fullWidth>
      <DialogTitle>{t('title', { name: project.name })}</DialogTitle>
      <DialogContent>
        {members === null ? (
          <K8sLoading minHeight={120} />
        ) : members.length === 0 ? (
          <Typography variant='body2' sx={{ color: 'text.secondary', py: 1 }}>{t('empty')}</Typography>
        ) : (
          <List dense disablePadding data-testid='project-members'>
            {members.map(m => (
              <ListItem
                key={m.id} divider
                secondaryAction={confirming === m.id ? (
                  <Box sx={{ display: 'flex', gap: 0.5 }}>
                    <Button size='small' onClick={() => setConfirming(null)} disabled={busy}>{t('cancel')}</Button>
                    <Button size='small' color='error' variant='contained' onClick={() => { void remove(m.id) }} disabled={busy}>{t('confirmRemove')}</Button>
                  </Box>
                ) : (
                  <Tooltip title={t('remove')}>
                    <IconButton size='small' edge='end' aria-label={t('remove')} onClick={() => setConfirming(m.id)} disabled={busy}>
                      <i className='ri-user-unfollow-line' style={{ fontSize: 17 }} />
                    </IconButton>
                  </Tooltip>
                )}
              >
                <ListItemText
                  primary={m.user.name ? `${m.user.name} (${m.user.email})` : m.user.email}
                  secondary={<Chip size='small' variant='outlined' label={t(`role.${m.role.id}`)} sx={{ height: 20, fontSize: '0.72rem', mt: 0.25 }} />}
                  slotProps={{ secondary: { component: 'div' } }}
                />
              </ListItem>
            ))}
          </List>
        )}
        <Typography variant='subtitle2' sx={{ mt: 2, mb: 1 }}>{t('addTitle')}</Typography>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
          <Autocomplete
            size='small' options={users} value={user} onChange={(_, v) => setUser(v)}
            getOptionLabel={u => (u.name ? `${u.name} (${u.email})` : u.email)}
            isOptionEqualToValue={(a, b) => a.id === b.id}
            renderInput={params => <TextField {...params} placeholder={t('user')} slotProps={{ ...params.slotProps, htmlInput: { ...params.slotProps.htmlInput, 'aria-label': t('user') } }} />}
          />
          <Select size='small' value={role} onChange={e => setRole(e.target.value as K8sProjectRole)} sx={SMALL_SELECT_SX} inputProps={{ 'aria-label': t('roleLabel') }}>
            {K8S_PROJECT_ROLES.map(r => (
              <MenuItem key={r} value={r}>
                <Box>
                  <Typography variant='body2'>{t(`role.${r}`)}</Typography>
                  <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t(`roleHelp.${r}`)}</Typography>
                </Box>
              </MenuItem>
            ))}
          </Select>
        </Box>
        {error && <Alert severity='error' sx={{ mt: 1.5 }}>{error}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('close')}</Button>
        <Button
          variant='contained' onClick={() => { void add() }} disabled={busy || !user || (!!user && taken.has(`${user.id}:${role}`))}
          startIcon={busy ? <K8sSpinner size={14} /> : <i className='ri-user-add-line' />}
        >
          {t('add')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}

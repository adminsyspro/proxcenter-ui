'use client'
import { Alert, Box, Button, Chip, Drawer, IconButton, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import type { AccessGrant, AccessRule, AccessSubject } from '@/lib/k8s/access/model'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { sidePanelSlots } from '../sidePanel'
import { SUBJECT_ICON, subjectLabel } from '../drawer/SubjectList'
import type { Incomplete } from './useAccess'

type RoleRef = AccessGrant['role']
/** Pages of 500, ten at most per list (server side). */
export const LIST_BOUND = 5000

function RuleLine({ rule }: { rule: AccessRule }) {
  const t = useTranslations('kubernetes.access.panel')
  const what = [...rule.resources, ...rule.nonResourceURLs].join(', ') || '-'
  const groups = rule.apiGroups.map(g => (g === '' ? 'core' : g)).join(', ')
  return (
    <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1, py: 0.25 }}>
      {rule.sensitive
        ? <Tooltip title={t('sensitiveRule')}><Box component="i" className="ri-error-warning-line" aria-label={t('sensitiveRule')} sx={{ color: 'warning.main', fontSize: 15, mt: 0.25, flexShrink: 0 }} /></Tooltip>
        : <Box component="i" className="ri-checkbox-blank-circle-line" aria-hidden sx={{ color: 'text.disabled', fontSize: 9, mt: 0.75, flexShrink: 0 }} />}
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Typography variant="body2" sx={{ fontSize: '0.8rem', fontWeight: 600, wordBreak: 'break-word' }}>{what}</Typography>
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', wordBreak: 'break-word' }}>
          {rule.verbs.join(', ')}{groups ? ` · ${groups}` : ''}{rule.resourceNames.length ? ` · ${rule.resourceNames.join(', ')}` : ''}
        </Typography>
      </Box>
    </Box>
  )
}

function GrantBlock({ grant, onOpenRole }: { grant: AccessGrant; onOpenRole?: (role: RoleRef) => void }) {
  const t = useTranslations('kubernetes.access.panel')
  const scope = 'cluster' in grant.scope ? t('wholeCluster') : t('namespace', { namespace: grant.scope.namespace })
  const roleLabel = `${grant.role.kind}/${grant.role.name}`
  const bindingLabel = `${grant.binding.kind} ${grant.binding.namespace ? `${grant.binding.namespace}/` : ''}${grant.binding.name}`
  return (
    <Box component="li" sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1, p: 1, display: 'flex', flexDirection: 'column', gap: 0.5 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
        <Box component="i" className={'cluster' in grant.scope ? 'ri-global-line' : 'ri-stack-line'} sx={{ color: 'text.secondary', fontSize: 15 }} aria-hidden />
        <Typography variant="body2" sx={{ fontWeight: 700, fontSize: '0.8rem' }}>{scope}</Typography>
        {onOpenRole && !grant.role.missing && !grant.role.unknown
          ? <Button size="small" onClick={() => onOpenRole(grant.role)} sx={{ textTransform: 'none', py: 0, minWidth: 0 }}>{roleLabel}</Button>
          : <Typography variant="body2" sx={{ fontSize: '0.8rem' }}>{roleLabel}</Typography>}
        {grant.role.missing && <Chip size="small" color="warning" variant="outlined" label={t('roleMissing')} sx={{ height: 20 }} />}
        {grant.role.unknown && <Chip size="small" variant="outlined" label={t('roleUnknown')} sx={{ height: 20 }} />}
      </Box>
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
        {bindingLabel}{grant.via ? ` · ${t('via', { group: grant.via })}` : ''}
      </Typography>
      {/* The rules an attacker would want come first; a stable sort keeps the role's order otherwise. */}
      {[...grant.rules].sort((a, b) => Number(b.sensitive) - Number(a.sensitive)).map((r, i) => <RuleLine key={`${i}:${r.resources.join(',')}:${r.verbs.join(',')}`} rule={r} />)}
    </Box>
  )
}

/** Which lists were refused, could not be read, or were cut: what the computation could not see. */
export function IncompleteAlerts({ incomplete }: { incomplete: Incomplete }) {
  const t = useTranslations('kubernetes.access')
  return (
    <>
      {incomplete.refused.length > 0 && <Alert severity="warning">{t('refused', { lists: incomplete.refused.join(', ') })}</Alert>}
      {incomplete.failed.length > 0 && <Alert severity="warning">{t('failed', { lists: incomplete.failed.join(', ') })}</Alert>}
      {incomplete.truncated.length > 0 && <Alert severity="warning">{t('truncated', { lists: incomplete.truncated.join(', '), cap: LIST_BOUND })}</Alert>}
    </>
  )
}

/** What one subject may do: one block per binding that reaches it. */
export function SubjectPanel({ subject, grants, state, incomplete, onClose, onOpenRole }: {
  subject: AccessSubject | null
  grants: AccessGrant[]
  state: 'loading' | 'error' | 'ready'
  /** Lists the server could not read in full: the panel says so instead of stating an absence. */
  incomplete?: Incomplete
  onClose: () => void
  onOpenRole?: (role: RoleRef) => void
}) {
  const t = useTranslations('kubernetes.access')
  const label = subject ? subjectLabel(subject) : ''
  const partial = !!incomplete && incomplete.refused.length + incomplete.failed.length + incomplete.truncated.length > 0
  return (
    <Drawer anchor="right" open={!!subject} onClose={onClose} slotProps={sidePanelSlots(560, { role: 'dialog', 'aria-label': label })}>
      {subject && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <Box component="i" className={SUBJECT_ICON[subject.kind]} sx={{ fontSize: 18, color: 'text.secondary' }} aria-hidden />
            <Typography variant="h6" noWrap sx={{ flex: 1, minWidth: 0 }} title={label}>{label}</Typography>
            {subject.clusterAdmin && <Chip size="small" color="error" variant="outlined" label={t('clusterAdmin')} />}
            {subject.sensitive && <Chip size="small" color="warning" variant="outlined" label={t('sensitive')} />}
            <IconButton size="small" aria-label={t('panel.close')} onClick={onClose}><i className="ri-close-line" /></IconButton>
          </Box>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>{t(`kind.${subject.kind}`)}</Typography>
          {state === 'loading' && <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}><K8sSpinner size={24} /></Box>}
          {state === 'error' && <Alert severity="error">{t('panel.error')}</Alert>}
          {state === 'ready' && incomplete && <IncompleteAlerts incomplete={incomplete} />}
          {state === 'ready' && grants.length === 0 && <Typography variant="body2" color="text.secondary">{t(partial ? 'panel.noRightsIncomplete' : 'panel.noRights')}</Typography>}
          {state === 'ready' && grants.length > 0 && (
            <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
              {grants.map(g => <GrantBlock key={`${g.binding.kind}/${g.binding.namespace ?? ''}/${g.binding.name}/${g.via ?? ''}`} grant={g} onOpenRole={onOpenRole} />)}
            </Box>
          )}
        </Box>
      )}
    </Drawer>
  )
}

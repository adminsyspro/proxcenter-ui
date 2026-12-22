'use client'
import { useState } from 'react'
import {
  Alert, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, IconButton, MenuItem, Radio, RadioGroup,
  Table, TableBody, TableCell, TableHead, TableRow, TextField, Tooltip, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import { RULE_IDS, ruleIncomplete, type PolicySettings, type RuleId, type RuleSetting } from '@/lib/k8s/policies/catalog'
import { RuleDialog } from './RuleDialog'
import { modeOf, saveErrorKey, withMode, withRule, type PoliciesInfo, type PolicyStatusView, type RuleMode } from './policiesUi'

const ROW_SX = { '& td': { py: 0.5, height: 36 } } as const

/** A policy's state in the cluster: accepted by Kyverno, or what it said. */
function StateChip({ status, t }: { status: PolicyStatusView | undefined; t: (k: string) => string }) {
  if (!status) return null
  if (status.ready === false) {
    return <Tooltip title={status.message ?? ''}><Chip size="small" variant="outlined" color="error" label={t('state.error')} /></Tooltip>
  }
  return <Chip size="small" variant="outlined" label={t(status.ready ? 'state.ready' : 'state.pending')} />
}

/**
 * ProxCenter's rules: each one off, in Audit (reported) or in Enforce
 * (refused), its parameters, the resources in violation; then the policies
 * written by others, read only. Enforce is confirmed with the count of
 * resources it would refuse today.
 */
export function RulesTab({ clusterId, info, namespaces, onChanged, onShowViolations }: {
  clusterId: string
  info: PoliciesInfo
  namespaces: string[]
  onChanged: () => void
  onShowViolations: (policy: string) => void
}) {
  const t = useTranslations('kubernetes.policies')
  const [editing, setEditing] = useState<RuleId | null>(null)
  const [enforcing, setEnforcing] = useState<RuleId | null>(null)
  const [failureOpen, setFailureOpen] = useState(false)
  const [busy, setBusy] = useState<RuleId | 'failure' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const manage = info.canManage
  const settings = info.settings

  /** Sends the whole settings; the cluster's answer as a sentence, null when it took them. */
  async function save(next: PolicySettings): Promise<string | null> {
    const res = await fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/policies`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(next),
    }).catch(() => null)
    if (res?.ok) { onChanged(); return null }
    const body = await res?.json().catch(() => null)
    return t(`saveError.${saveErrorKey(body?.error)}`)
  }

  async function setMode(id: RuleId, mode: RuleMode) {
    const rule = settings.rules[id]
    // A rule that needs a list it does not have yet opens its parameters first.
    if (mode !== 'off' && ruleIncomplete(id, { ...rule, enabled: true })) { setEditing(id); return }
    if (mode === 'Enforce' && modeOf(rule) !== 'Enforce') { setEnforcing(id); return }
    setBusy(id)
    setError(await save(withMode(settings, id, mode)))
    setBusy(null)
  }

  async function confirmEnforce() {
    if (!enforcing) return
    setBusy(enforcing)
    const failed = await save(withMode(settings, enforcing, 'Enforce'))
    setBusy(null)
    setError(failed)
    setEnforcing(null)
  }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <Typography variant="body2" sx={{ color: 'text.secondary', flex: 1 }}>{t(manage ? 'rulesIntro' : 'rulesIntroReadOnly')}</Typography>
        {/* A setting changed once in a while: an icon with its tooltip. */}
        {manage && (
          <Tooltip title={t('failure.button')}>
            <IconButton size="small" aria-label={t('failure.button')} onClick={() => setFailureOpen(true)}><i className="ri-settings-3-line" style={{ fontSize: 18 }} /></IconButton>
          </Tooltip>
        )}
      </Box>
      {info.presence === 'foreign' && <Alert severity="info">{t('foreign')}</Alert>}
      {error && <Alert severity="error" onClose={() => setError(null)}>{error}</Alert>}

      <Table size="small" sx={{ tableLayout: 'fixed', ...ROW_SX }}>
        <TableHead>
          <TableRow>
            <TableCell>{t('col.rule')}</TableCell>
            <TableCell sx={{ width: 150 }}>{t('col.mode')}</TableCell>
            <TableCell sx={{ width: 110 }}>{t('col.violations')}</TableCell>
            <TableCell sx={{ width: 110 }}>{t('col.state')}</TableCell>
            <TableCell sx={{ width: 44 }} />
          </TableRow>
        </TableHead>
        <TableBody>
          {RULE_IDS.map(id => {
            const rule = settings.rules[id]
            const mode = modeOf(rule)
            const count = info.counts[id] ?? 0
            return (
              <TableRow key={id} hover data-testid={`rule-${id}`}>
                <TableCell>
                  <Tooltip title={t(`rule.${id}.desc`)} placement="top-start">
                    <Typography variant="body2" noWrap sx={{ fontWeight: 600 }}>{t(`rule.${id}.name`)}</Typography>
                  </Tooltip>
                </TableCell>
                <TableCell>
                  {manage ? (
                    <TextField
                      select size="small" fullWidth value={mode} disabled={busy !== null}
                      onChange={e => { void setMode(id, e.target.value as RuleMode) }} sx={SMALL_SELECT_SX}
                      slotProps={{ htmlInput: { 'aria-label': `${t('col.mode')} ${t(`rule.${id}.name`)}` } }}
                    >
                      {(['off', 'Audit', 'Enforce'] as const).map(m => <MenuItem key={m} value={m}>{t(`mode.${m}`)}</MenuItem>)}
                    </TextField>
                  ) : <Typography variant="body2">{t(`mode.${mode}`)}</Typography>}
                </TableCell>
                <TableCell>
                  {mode !== 'off' && (count > 0
                    ? <Chip size="small" variant="outlined" color="warning" label={count} onClick={() => onShowViolations(`pxc-${id}`)} aria-label={t('showViolations', { count })} />
                    : <Typography variant="body2" sx={{ color: 'text.disabled' }}>0</Typography>)}
                </TableCell>
                <TableCell>
                  {busy === id ? <K8sSpinner size={14} /> : mode !== 'off' && <StateChip status={info.policies.ours[id]} t={t} />}
                </TableCell>
                <TableCell>
                  {manage && (
                    <Tooltip title={t('edit')}>
                      <IconButton size="small" aria-label={`${t('edit')} ${t(`rule.${id}.name`)}`} onClick={() => setEditing(id)}><i className="ri-equalizer-line" style={{ fontSize: 16 }} /></IconButton>
                    </Tooltip>
                  )}
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>

      {info.policies.external.length > 0 && (
        <Box>
          <Typography variant="subtitle2" sx={{ mb: 0.5 }}>{t('external.title')}</Typography>
          <Typography variant="caption" component="div" sx={{ color: 'text.secondary', mb: 0.5 }}>{t('external.help')}</Typography>
          <Table size="small" sx={ROW_SX}>
            <TableBody>
              {info.policies.external.map(p => (
                <TableRow key={p.name}>
                  <TableCell sx={{ fontFamily: 'monospace', fontSize: 13 }}>{p.name}</TableCell>
                  <TableCell sx={{ width: 150 }}>{p.actions.join(', ')}</TableCell>
                  <TableCell sx={{ width: 110 }}><StateChip status={p} t={t} /></TableCell>
                  <TableCell sx={{ width: 44 }}>
                    <Chip size="small" variant="outlined" label={t('external.badge')} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Box>
      )}

      {editing && (
        <RuleDialog
          id={editing} value={settings.rules[editing]} exposure={info.exposure} namespaces={namespaces}
          onClose={() => setEditing(null)}
          onSave={async (rule: RuleSetting) => {
            const failed = await save(withRule(settings, editing, rule))
            if (!failed) setEditing(null)
            return failed
          }}
        />
      )}

      {enforcing && (
        <Dialog open onClose={busy ? undefined : () => setEnforcing(null)} maxWidth="sm" fullWidth>
          <DialogTitle>{t('enforce.title', { rule: t(`rule.${enforcing}.name`) })}</DialogTitle>
          <DialogContent>
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, mt: 0.5 }}>
              <Typography variant="body2">{t('enforce.what')}</Typography>
              {(info.counts[enforcing] ?? 0) > 0
                ? <Alert severity="warning">{t('enforce.count', { count: info.counts[enforcing] ?? 0 })}</Alert>
                : <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t(modeOf(settings.rules[enforcing]) === 'off' ? 'enforce.unknown' : 'enforce.none')}</Typography>}
              <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('enforce.existing')}</Typography>
            </Box>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setEnforcing(null)} disabled={busy !== null}>{t('cancel')}</Button>
            <Button variant="contained" color="warning" onClick={() => { void confirmEnforce() }} disabled={busy !== null} startIcon={busy ? <K8sSpinner size={14} /> : undefined}>{t('enforce.confirm')}</Button>
          </DialogActions>
        </Dialog>
      )}

      {failureOpen && (
        <FailureDialog
          value={settings.failClosed} replicas={info.brick?.replicas ?? 1}
          onClose={() => setFailureOpen(false)}
          onSave={async failClosed => {
            const failed = await save({ ...settings, failClosed })
            if (!failed) setFailureOpen(false)
            return failed
          }}
        />
      )}
    </Box>
  )
}

/** What happens to a request Kyverno could not judge: let through (default), or refused with 3 replicas only. */
function FailureDialog({ value, replicas, onClose, onSave }: { value: boolean; replicas: number; onClose: () => void; onSave: (failClosed: boolean) => Promise<string | null> }) {
  const t = useTranslations('kubernetes.policies')
  const [draft, setDraft] = useState(value)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function save() {
    setBusy(true)
    setError(await onSave(draft))
    setBusy(false)
  }
  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{t('failure.title')}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, mt: 0.5 }}>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('failure.intro')}</Typography>
          <RadioGroup value={draft ? 'fail' : 'ignore'} onChange={e => setDraft(e.target.value === 'fail')}>
            <FormControlLabel value="ignore" control={<Radio size="small" />} label={t('failure.ignore')} />
            <FormControlLabel value="fail" control={<Radio size="small" />} label={t('failure.fail')} disabled={replicas < 3} />
          </RadioGroup>
          {replicas < 3 && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('failure.needsReplicas')}</Typography>}
          {error && <Alert severity="error">{error}</Alert>}
        </Box>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button variant="contained" disabled={busy || draft === value} onClick={() => { void save() }} startIcon={busy ? <K8sSpinner size={14} /> : <i className="ri-save-line" />}>{t('save')}</Button>
      </DialogActions>
    </Dialog>
  )
}

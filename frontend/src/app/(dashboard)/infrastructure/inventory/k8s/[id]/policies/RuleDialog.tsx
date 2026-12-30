'use client'
import { useEffect, useState } from 'react'
import { Alert, Autocomplete, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, Switch, TextField, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import { RULE_PARAMS, RULE_WITHOUT_EXCLUSIONS, isLabelKey, isNamespaceName, isRegistry, type RuleId, type RuleSetting } from '@/lib/k8s/policies/catalog'
import { FormRow } from '../../registries/FormRow'
import { registryEntry } from './policiesUi'

/** A list typed entry by entry (Enter), each checked; chips stay small and outlined. */
function ListField({ label, value, onChange, valid, options = [], placeholder }: {
  label: string; value: string[]; onChange: (v: string[]) => void; valid: (s: string) => boolean; options?: string[]; placeholder?: string
}) {
  return (
    <Autocomplete
      multiple freeSolo size="small" options={options.filter(o => !value.includes(o))} value={value}
      onChange={(_, v) => onChange([...new Set(v.map(x => String(x).trim()).filter(x => x && valid(x)))])}
      renderValue={(v, getItemProps) => v.map((x, i) => {
        const { key, ...rest } = getItemProps({ index: i })
        return <Chip key={key} size="small" variant="outlined" label={x} {...rest} />
      })}
      renderInput={params => <TextField {...params} placeholder={value.length ? undefined : placeholder} slotProps={{ ...params.slotProps, htmlInput: { ...params.slotProps.htmlInput, 'aria-label': label } }} />}
      sx={{ flex: 1 }}
    />
  )
}

/**
 * A rule's parameters and the namespaces it leaves alone. Rule 4 takes its
 * values from the members' exposure setting (Projects view), rule 8 has
 * none: they are said, not edited.
 */
export function RuleDialog({ id, value, exposure, namespaces, onClose, onSave }: {
  id: RuleId
  value: RuleSetting
  exposure: { nodePort: boolean; loadBalancer: boolean }
  namespaces: string[]
  onClose: () => void
  onSave: (rule: RuleSetting) => Promise<string | null>
}) {
  const t = useTranslations('kubernetes.policies')
  const [draft, setDraft] = useState<RuleSetting>(value)
  const [orgRegistries, setOrgRegistries] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const params = RULE_PARAMS[id]
  const setParam = (k: keyof RuleSetting['params'], v: unknown) => setDraft(d => ({ ...d, params: { ...d.params, [k]: v } }))

  // The organization's registries: offered, and filled in when the rule has none yet.
  useEffect(() => {
    if (id !== 'allowed-registries') return
    const ac = new AbortController()
    fetch('/api/v1/k8s/registries', { signal: ac.signal, cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then((body: { registries?: { registryHost?: string; namespace?: string | null }[] } | null) => {
        const list = [...new Set((body?.registries ?? []).map(registryEntry).filter((x): x is string => !!x && isRegistry(x)))]
        setOrgRegistries(list)
        setDraft(d => ((d.params.registries ?? []).length ? d : { ...d, params: { ...d.params, registries: list } }))
      })
      .catch(() => undefined)
    return () => ac.abort()
  }, [id])

  const missing = (id === 'allowed-registries' && !(draft.params.registries ?? []).length) || (id === 'required-labels' && !(draft.params.labels ?? []).length)

  async function save() {
    setBusy(true)
    setError(await onSave(draft))
    setBusy(false)
  }

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{t(`rule.${id}.name`)}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, mt: 0.5 }}>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t(`rule.${id}.desc`)}</Typography>
          {params.includes('registries') && (
            <FormRow icon="ri-database-2-line" label={t('param.registries')}>
              <ListField label={t('param.registries')} value={draft.params.registries ?? []} onChange={v => setParam('registries', v)} valid={isRegistry} options={orgRegistries} placeholder="registry.example.com/team" />
            </FormRow>
          )}
          {params.includes('cpuLimit') && (
            <FormRow icon="ri-cpu-line" label={t('param.cpuLimit')}>
              <Switch size="small" checked={draft.params.cpuLimit === true} onChange={e => setParam('cpuLimit', e.target.checked)} slotProps={{ input: { 'aria-label': t('param.cpuLimit') } }} />
            </FormRow>
          )}
          {params.includes('labels') && (
            <FormRow icon="ri-price-tag-3-line" label={t('param.labels')}>
              <ListField label={t('param.labels')} value={draft.params.labels ?? []} onChange={v => setParam('labels', v)} valid={isLabelKey} placeholder="app.kubernetes.io/name" />
            </FormRow>
          )}
          {params.includes('level') && (
            <FormRow icon="ri-shield-user-line" label={t('param.level')}>
              <TextField select size="small" fullWidth value={draft.params.level ?? 'baseline'} onChange={e => setParam('level', e.target.value)} sx={SMALL_SELECT_SX} slotProps={{ htmlInput: { 'aria-label': t('param.level') } }}>
                <MenuItem value="baseline">{t('level.baseline')}</MenuItem>
                <MenuItem value="restricted">{t('level.restricted')}</MenuItem>
              </TextField>
            </FormRow>
          )}
          {id === 'service-exposure' && (
            <>
              <FormRow icon="ri-door-open-line" label="NodePort"><Typography variant="body2">{t(exposure.nodePort ? 'exposure.allowed' : 'exposure.refused')}</Typography></FormRow>
              <FormRow icon="ri-share-forward-line" label="LoadBalancer"><Typography variant="body2">{t(exposure.loadBalancer ? 'exposure.allowed' : 'exposure.refused')}</Typography></FormRow>
              <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('exposure.where')}</Typography>
            </>
          )}
          {!RULE_WITHOUT_EXCLUSIONS.has(id) && (
            <FormRow icon="ri-folder-forbid-line" label={t('param.excluded')}>
              <ListField label={t('param.excluded')} value={draft.excluded} onChange={v => setDraft(d => ({ ...d, excluded: v }))} valid={isNamespaceName} options={namespaces} />
            </FormRow>
          )}
          {missing && draft.enabled && <Alert severity="warning">{t(`incomplete.${id === 'allowed-registries' ? 'registries' : 'labels'}`)}</Alert>}
          {error && <Alert severity="error">{error}</Alert>}
        </Box>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button variant="contained" onClick={() => { void save() }} disabled={busy || (missing && draft.enabled)} startIcon={busy ? <K8sSpinner size={14} /> : <i className="ri-save-line" />}>{t('save')}</Button>
      </DialogActions>
    </Dialog>
  )
}

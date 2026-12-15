'use client'
import { useEffect, useState } from 'react'
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, TextField, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import K8sLoading from '@/components/k8s/K8sLoading'
import { YamlEditor } from './YamlEditor'
import { ApplyReview, type ApplyResult } from './ApplyReview'
import { applyErrorKey } from './applyErrors'

type Step = 'loading' | 'edit' | 'review' | 'done'

/**
 * Edits the YAML of a resource (`edit` given), or imports YAML (`namespace`
 * proposed for namespaced objects that have none). Review runs a dry run and
 * shows what would change; Apply writes it. k8s.manage.
 */
export function YamlApplyDialog({ clusterId, edit, namespace, initial, onClose, onApplied }: {
  clusterId: string
  /** The resource edited; absent to import YAML. */
  edit?: { kind: string; namespace?: string; name: string }
  namespace?: string
  /**
   * YAML the dialog opens with, written elsewhere (the deployment form): the
   * text to import, or, for an edit, the text changed and the resource as it
   * was `loaded`, which is then not read again.
   */
  initial?: { text: string; loaded?: string }
  onClose: () => void
  onApplied: () => void
}) {
  const t = useTranslations('kubernetes.yaml')
  const preloaded = !!edit && initial?.loaded !== undefined
  const [step, setStep] = useState<Step>(edit && !preloaded ? 'loading' : 'edit')
  const [text, setText] = useState(initial?.text ?? '')
  const [loaded, setLoaded] = useState(initial?.loaded ?? '')
  const [ns, setNs] = useState(namespace || 'default')
  const [results, setResults] = useState<ApplyResult[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!edit || preloaded) return
    let live = true
    const q = new URLSearchParams({ kind: edit.kind, name: edit.name, ...(edit.namespace ? { namespace: edit.namespace } : {}) })
    fetch(`/api/v1/k8s/clusters/${clusterId}/manifest?${q}`, { cache: 'no-store' })
      .then(async res => ({ ok: res.ok, body: await res.json().catch(() => null) }))
      .then(({ ok, body }) => {
        if (!live) return
        if (ok && typeof body?.yaml === 'string') { setText(body.yaml); setLoaded(body.yaml); setStep('edit') } else { setError(t(`error.${applyErrorKey(body?.error)}`)); setStep('edit') }
      })
      .catch(() => { if (live) { setError(t('error.unreachable')); setStep('edit') } })
    return () => { live = false }
  }, [clusterId, edit, preloaded, t])

  const kindInYaml = /^kind:\s*(\S+)/m.exec(loaded)?.[1]
  const run = async (dryRun: boolean) => {
    setBusy(true)
    setError(null)
    const body = edit
      ? { yaml: text, mode: 'edit', dryRun, expect: { kind: kindInYaml ?? '', namespace: edit.namespace, name: edit.name } }
      : { yaml: text, mode: 'import', dryRun, namespace: ns }
    const res = await fetch(`/api/v1/k8s/clusters/${clusterId}/manifest`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null)
    const answer = await res?.json().catch(() => null)
    setBusy(false)
    if (!res?.ok || !Array.isArray(answer?.results)) {
      const code = applyErrorKey(answer?.error)
      setError(answer?.message ? `${t(`error.${code}`)} ${answer.message}` : t(`error.${code}`))
      return
    }
    setResults(answer.results)
    setStep(dryRun ? 'review' : 'done')
    if (!dryRun && answer.results.some((r: ApplyResult) => r.action !== 'failed')) onApplied()
  }

  const failed = results?.some(r => r.action === 'failed') ?? false
  const nothing = results?.every(r => r.action === 'unchanged') ?? false
  const title = edit ? t('editTitle', { name: edit.name }) : t('importTitle')

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth="md" fullWidth>
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        {step === 'loading' && <K8sLoading minHeight={300} />}
        {step === 'edit' && (
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, pt: 0.5 }}>
            {!edit && (
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                <Typography variant="body2" sx={{ width: 190, flexShrink: 0 }}>{t('namespace')}</Typography>
                <TextField size="small" value={ns} onChange={e => setNs(e.target.value.trim())} sx={{ width: 260 }} slotProps={{ htmlInput: { 'aria-label': t('namespace') } }} helperText={t('namespaceHelp')} />
              </Box>
            )}
            {edit && kindInYaml === 'Secret' && <Alert severity="warning">{t('secretShown')}</Alert>}
            <YamlEditor value={text} onChange={setText} label={title} placeholder={edit ? undefined : t('importPlaceholder')} />
          </Box>
        )}
        {(step === 'review' || step === 'done') && results && (
          <Box sx={{ pt: 1.5 }}>
            <ApplyReview results={results} done={step === 'done'} />
          </Box>
        )}
        {error && <Alert severity="error" sx={{ mt: 1.5 }}>{error}</Alert>}
      </DialogContent>
      {/* Buttons at the bottom right; Back to the YAML alone on the left. */}
      <DialogActions sx={{ justifyContent: 'flex-end' }}>
        {step === 'review' && <Button onClick={() => setStep('edit')} disabled={busy} sx={{ mr: 'auto' }} startIcon={<i className="ri-arrow-left-line" />}>{t('back')}</Button>}
        <Button onClick={onClose} disabled={busy}>{step === 'done' ? t('close') : t('cancel')}</Button>
        {step === 'edit' && (
          <Button variant="contained" onClick={() => { void run(true) }} disabled={busy || !text.trim() || (!!edit && text === loaded)} startIcon={busy ? <K8sSpinner size={14} /> : <i className="ri-eye-line" />}>
            {t('review')}
          </Button>
        )}
        {step === 'review' && (
          <Button variant="contained" onClick={() => { void run(false) }} disabled={busy || failed || nothing} startIcon={busy ? <K8sSpinner size={14} /> : <i className="ri-check-line" />}>
            {t('apply')}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  )
}

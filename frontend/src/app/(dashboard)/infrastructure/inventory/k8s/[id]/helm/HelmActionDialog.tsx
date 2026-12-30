'use client'
import { useCallback, useEffect, useState } from 'react'
import {
  Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Switch, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import { HELM_ICON, OPERATION_POLL_MS, releasePath, type HelmOperation } from './helmUi'
import { isActingAsError, writeErrorMessageKey } from './chartUi'
import K8sSpinner from '@/components/k8s/K8sSpinner'

export type HelmAction =
  | { kind: 'rollback'; revision: number; from: number | null }
  | { kind: 'uninstall' }

type Phase = { step: 'confirm' } | { step: 'running'; opId: string } | { step: 'done' } | { step: 'failed'; message: string }

const LABEL_WIDTH = 170

function Line({ icon, label, children }: { icon: string; label: string; children: React.ReactNode }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minHeight: 36 }}>
      <i className={icon} style={{ fontSize: 16, opacity: 0.75, width: 18 }} />
      <Typography variant="body2" sx={{ color: 'text.secondary', width: LABEL_WIDTH, flexShrink: 0 }}>{label}</Typography>
      <Box sx={{ flex: 1, minWidth: 0 }}>{children}</Box>
    </Box>
  )
}

/** Starts the action, then follows the operation until it ends. */
async function start(clusterId: string, release: { namespace: string; name: string }, action: HelmAction, keepHistory: boolean): Promise<{ opId?: string; message?: string; code?: string }> {
  const body = action.kind === 'rollback' ? { revision: action.revision } : { keepHistory }
  const res = await fetch(`${releasePath(clusterId, release)}/${action.kind}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const json = await res.json().catch(() => null)
  if (!res.ok || typeof json?.id !== 'string') {
    if (isActingAsError(json?.error)) return { code: json.error }
    return { message: json?.message ?? json?.error ?? `HTTP ${res.status}` }
  }
  return { opId: json.id }
}

/** Asks for the operation every OPERATION_POLL_MS until it ends, then hands it over once. */
function useOperation(clusterId: string, opId: string | null, onEnd: (op: HelmOperation) => void) {
  useEffect(() => {
    if (!opId) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      const res = await fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/helm/operations/${opId}`).catch(() => null)
      const op: HelmOperation | null = res?.ok ? await res.json().catch(() => null) : null
      if (stopped) return
      if (op && op.status !== 'running') onEnd(op)
      else timer = setTimeout(() => { void poll() }, OPERATION_POLL_MS)
    }
    timer = setTimeout(() => { void poll() }, OPERATION_POLL_MS)
    return () => { stopped = true; clearTimeout(timer) }
  }, [clusterId, opId, onEnd])
}

/** The message under the confirmation: what Helm is about to do. */
function explainKey(action: HelmAction, keepHistory: boolean): string {
  if (action.kind === 'rollback') return 'rollback.explain'
  return keepHistory ? 'uninstall.explainKeep' : 'uninstall.explain'
}

/** Confirmation, then progress, of a rollback or an uninstall. */
export function HelmActionDialog({
  clusterId, release, action, onClose, onDone,
}: {
  clusterId: string
  release: { namespace: string; name: string }
  action: HelmAction
  onClose: () => void
  onDone: (succeeded: boolean) => void
}) {
  const t = useTranslations('kubernetes.helm')
  const tc = useTranslations('common')
  const [phase, setPhase] = useState<Phase>({ step: 'confirm' })
  const [keepHistory, setKeepHistory] = useState(false)
  const opId = phase.step === 'running' ? phase.opId : null

  useOperation(clusterId, opId, useCallback((op: HelmOperation) => {
    setPhase(op.status === 'succeeded' ? { step: 'done' } : { step: 'failed', message: op.error ?? '' })
    onDone(op.status === 'succeeded')
  }, [onDone]))

  const confirm = () => {
    setPhase({ step: 'running', opId: '' })
    void start(clusterId, release, action, keepHistory).then(r => setPhase(r.opId
      ? { step: 'running', opId: r.opId }
      : { step: 'failed', message: r.code ? t(writeErrorMessageKey(r.code)) : r.message ?? '' }))
  }

  const isRollback = action.kind === 'rollback'
  const kind = action.kind
  const running = phase.step === 'running'
  const title = t(`${kind}.title`, { name: release.name, revision: isRollback ? action.revision : 0 })

  return (
    <Dialog open onClose={running ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className={isRollback ? 'ri-arrow-go-back-line' : 'ri-delete-bin-line'} />
        {title}
      </DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
        <Line icon={HELM_ICON} label={t('col.name')}><Typography variant="body2" sx={{ fontWeight: 600 }}>{release.name}</Typography></Line>
        <Line icon="ri-stack-line" label={t('col.namespace')}><Typography variant="body2">{release.namespace}</Typography></Line>
        {isRollback && action.from !== null && (
          <Line icon="ri-history-line" label={t('rollback.revisions')}>
            <Typography variant="body2">{t('rollback.fromTo', { from: action.from, to: action.revision })}</Typography>
          </Line>
        )}
        {!isRollback && (
          <Line icon="ri-archive-line" label={t('uninstall.keepHistory')}>
            <Switch size="small" checked={keepHistory} disabled={phase.step !== 'confirm'} onChange={e => setKeepHistory(e.target.checked)} />
          </Line>
        )}
        <Alert severity={isRollback ? 'info' : 'warning'} sx={{ mt: 1 }}>
          {t(explainKey(action, keepHistory))}
        </Alert>
        {running && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, mt: 1 }}>
            <K8sSpinner size={18} />
            <Typography variant="body2">{t(`${kind}.running`)}</Typography>
          </Box>
        )}
        {phase.step === 'done' && <Alert severity="success" sx={{ mt: 1 }}>{t(`${kind}.done`)}</Alert>}
        {phase.step === 'failed' && (
          <Alert severity="error" sx={{ mt: 1, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
            {t(`${kind}.failed`)}
            {phase.message ? `: ${phase.message}` : ''}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        {phase.step === 'confirm' ? (
          <>
            <Button onClick={onClose}>{tc('cancel')}</Button>
            <Button variant="contained" color={isRollback ? 'primary' : 'error'} onClick={confirm}>
              {t(`${kind}.confirm`)}
            </Button>
          </>
        ) : (
          <Button onClick={onClose} disabled={running}>{tc('close')}</Button>
        )}
      </DialogActions>
    </Dialog>
  )
}

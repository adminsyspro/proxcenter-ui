'use client'
import { useEffect, useRef, useState } from 'react'
import { Alert, AlertTitle, Box, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { readErrorKey, releasePath } from './helmUi'
import { writeErrorKey, writeErrorMessageKey } from './chartUi'
import { useHelmOperation } from './useHelmOperation'

type Target = { namespace: string; release: string }

/**
 * What the release of a failed install is, read from its history (the route
 * of the release drawer):
 * - `own`: one revision, failed, never deployed: the failed install itself,
 *   which may be uninstalled to free the name;
 * - `taken`: anything else (a deployed revision, several revisions): the name
 *   is someone else's (Flux, the CLI, a token, another user), never uninstalled;
 * - `absent`: no release (the install failed before writing it), the name is free;
 * - `unread`: the history could not be read, with the key of its message.
 */
export type ReleaseOwnership =
  | { kind: 'checking' }
  | { kind: 'own' }
  | { kind: 'taken' }
  | { kind: 'absent' }
  | { kind: 'unread'; key: string }

/** Reads the history of the release and tells whose it is. */
export async function readOwnership(clusterId: string, target: Target, signal?: AbortSignal): Promise<ReleaseOwnership> {
  const res = await fetch(releasePath(clusterId, { namespace: target.namespace, name: target.release }), { cache: 'no-store', signal }).catch(() => null)
  const body = res ? await res.json().catch(() => null) : null
  if (res?.status === 404 && body?.error === 'not_found') return { kind: 'absent' }
  if (!res?.ok || !Array.isArray(body?.revisions)) return { kind: 'unread', key: `error.${readErrorKey(body?.error)}` }
  const revisions: { status?: string }[] = body.revisions
  return revisions.length === 1 && revisions[0]?.status === 'failed' ? { kind: 'own' } : { kind: 'taken' }
}

/** The refusal codes of a cluster read (readFailure), said as the Helm view says them. */
const READ_FAILURES = new Set(['forbidden', 'auth_failed', 'unreachable', 'config'])

/**
 * The message key of a refused uninstall, under kubernetes.helm. A 403 that
 * is not the cluster's (`forbidden`) is ProxCenter's: the right is missing.
 */
export function uninstallRefusalKey(status: number | undefined, code: string): string {
  if (READ_FAILURES.has(code)) return `error.${readErrorKey(code)}`
  if (status === 403) return 'deploy.uninstallForbidden'
  return writeErrorMessageKey(writeErrorKey(code))
}

type Uninstall =
  | { step: 'idle' }
  | { step: 'confirm' }
  /** Checking the release again, then sent; opId null until the 202 comes back. */
  | { step: 'sent'; opId: string | null }
  | { step: 'refused'; key: string }

/**
 * After a failed install: whose the release is (read when the failure shows,
 * and again just before the uninstall is sent), and the uninstall of the
 * install's own failed release (history not kept), followed to its end, then
 * the sheet handed back once. A release found gone has nothing to uninstall:
 * the sheet comes back at once.
 */
export function useUninstallThenBack(clusterId: string, target: Target, failedInstall: boolean, onBack: () => void) {
  const [state, setState] = useState<Uninstall>({ step: 'idle' })
  const [ownership, setOwnership] = useState<ReleaseOwnership>({ kind: 'checking' })
  const op = useHelmOperation(clusterId, state.step === 'sent' ? state.opId : null)
  const backRef = useRef(onBack)
  useEffect(() => { backRef.current = onBack }, [onBack])
  const backDone = useRef(false)
  const back = () => {
    if (backDone.current) return
    backDone.current = true
    backRef.current()
  }
  useEffect(() => {
    if (op.status !== 'succeeded' || backDone.current) return
    backDone.current = true
    backRef.current()
  }, [op.status])

  const { namespace, release } = target
  useEffect(() => {
    if (!failedInstall) return
    const ac = new AbortController()
    void readOwnership(clusterId, { namespace, release }, ac.signal).then(o => { if (!ac.signal.aborted) setOwnership(o) })
    return () => ac.abort()
  }, [clusterId, namespace, release, failedInstall])

  const confirm = async () => {
    setState({ step: 'sent', opId: null })
    // Read again: someone may have taken the name since the failure showed.
    const now = await readOwnership(clusterId, target)
    if (now.kind === 'absent') { back(); return }
    if (now.kind !== 'own') { setOwnership(now); setState({ step: 'idle' }); return }
    const res = await fetch(`${releasePath(clusterId, { namespace, name: release })}/uninstall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keepHistory: false }),
    }).catch(() => null)
    const body = res ? await res.json().catch(() => null) : null
    if (res?.ok && typeof body?.id === 'string') { setState({ step: 'sent', opId: body.id }); return }
    if (res?.status === 404 && body?.error === 'not_found') { back(); return }
    setState({ step: 'refused', key: uninstallRefusalKey(res?.status, String(body?.error ?? '')) })
  }

  const uninstalling = state.step === 'sent' && (state.opId === null || op.status === 'queued' || op.status === 'running')
  return {
    state,
    op,
    ownership,
    uninstalling,
    ask: () => setState({ step: 'confirm' }),
    cancel: () => setState({ step: 'idle' }),
    confirm: () => { void confirm() },
  }
}

export type UninstallControl = ReturnType<typeof useUninstallThenBack>

/** Why the release is not uninstalled, the confirmation, progress or failure of the uninstall: above the buttons. */
export function UninstallNotice({ u, target }: { u: UninstallControl; target: Target }) {
  const t = useTranslations('kubernetes.helm')
  const { state, op, ownership } = u
  if (state.step === 'confirm') {
    return <Alert severity="warning" sx={{ flexShrink: 0 }}>{t('deploy.uninstallConfirm', { namespace: target.namespace, release: target.release })}</Alert>
  }
  if (state.step === 'refused') {
    return <Alert severity="error" sx={{ flexShrink: 0 }}><AlertTitle>{t('uninstall.failed')}</AlertTitle>{t(state.key, { path: '' })}</Alert>
  }
  if (state.step === 'sent') {
    if (op.status === 'failed') {
      return (
        <Alert severity="error" sx={{ flexShrink: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
          <AlertTitle>{t('uninstall.failed')}</AlertTitle>
          {op.error}
        </Alert>
      )
    }
    if (op.status === 'lost') return <Alert severity="warning" sx={{ flexShrink: 0 }}>{t('chart.op.lost')}</Alert>
    return (
      <Box role="status" sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexShrink: 0 }}>
        <K8sSpinner size={16} />
        <Typography variant="body2">{t('uninstall.running')}</Typography>
      </Box>
    )
  }
  if (ownership.kind === 'taken') return <Alert severity="warning" sx={{ flexShrink: 0 }}>{t('deploy.nameTaken')}</Alert>
  if (ownership.kind === 'unread') return <Typography variant="caption" sx={{ color: 'text.secondary', flexShrink: 0 }}>{t(ownership.key)}</Typography>
  return null
}

'use client'
import { useEffect, useState } from 'react'
import { Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import {
  FOLLOW_MAX_MS, FOLLOW_POLL_MS, actionErrorKey, followDone, healthColor, objectPath, syncColor,
  type GitOpsAction, type GitOpsDetail, type GitOpsRow,
} from './gitopsUi'
import { ToolLogo } from './ToolLogo'

export const ACTION_ICON: Record<GitOpsAction, string> = {
  sync: 'ri-refresh-line',
  suspend: 'ri-pause-circle-line',
  resume: 'ri-play-circle-line',
}

type Phase =
  | { step: 'confirm' }
  | { step: 'sending' }
  | { step: 'following'; requestedAt?: string }
  | { step: 'done'; detail: GitOpsDetail | null; timedOut?: boolean }
  | { step: 'failed'; code: string }

const LABEL_WIDTH = 150

export function Line({ icon, label, children }: { icon: string; label: string; children: React.ReactNode }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minHeight: 32 }}>
      <i className={icon} style={{ fontSize: 16, opacity: 0.75, width: 18 }} />
      <Typography variant="body2" sx={{ width: LABEL_WIDTH, flexShrink: 0 }} color="text.secondary">{label}</Typography>
      <Box sx={{ flex: 1, minWidth: 0 }}>{children}</Box>
    </Box>
  )
}

async function readDetail(path: string): Promise<GitOpsDetail | null> {
  const res = await fetch(path).catch(() => null)
  return res?.ok ? res.json().catch(() => null) : null
}

/** Reads the object every FOLLOW_POLL_MS until the controller is done with the action, FOLLOW_MAX_MS at most. */
function useFollow(path: string, action: GitOpsAction, phase: Phase, onEnd: (detail: GitOpsDetail | null, timedOut: boolean) => void) {
  const following = phase.step === 'following'
  const requestedAt = phase.step === 'following' ? phase.requestedAt : undefined
  useEffect(() => {
    if (!following) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const started = Date.now()
    const poll = async () => {
      const detail = await readDetail(path)
      if (stopped) return
      if (detail && followDone(detail, action, requestedAt)) onEnd(detail, false)
      else if (Date.now() - started >= FOLLOW_MAX_MS) onEnd(detail, true)
      else timer = setTimeout(() => { void poll() }, FOLLOW_POLL_MS)
    }
    timer = setTimeout(() => { void poll() }, 1_000)
    return () => { stopped = true; clearTimeout(timer) }
  }, [path, action, following, requestedAt, onEnd])
}

/** Confirmation of a sync, suspend or resume, then the controller's answer. */
export function GitOpsActionDialog({
  clusterId, row, action, onClose, onDone,
}: {
  clusterId: string
  row: GitOpsRow
  action: GitOpsAction
  onClose: () => void
  onDone: () => void
}) {
  const t = useTranslations('kubernetes.gitops')
  const tc = useTranslations('common')
  const [phase, setPhase] = useState<Phase>({ step: 'confirm' })
  const path = objectPath(clusterId, row)
  const [onEnd] = useState(() => (detail: GitOpsDetail | null, timedOut: boolean) => {
    setPhase({ step: 'done', detail, timedOut })
    onDone()
  })
  useFollow(path, action, phase, onEnd)

  const confirm = () => {
    setPhase({ step: 'sending' })
    void fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) })
      .then(async res => {
        const json = await res.json().catch(() => null)
        if (!res.ok) { setPhase({ step: 'failed', code: json?.error ?? 'unreachable' }); return }
        setPhase({ step: 'following', requestedAt: json?.requestedAt })
      })
      .catch(() => setPhase({ step: 'failed', code: 'unreachable' }))
  }

  const busy = phase.step === 'sending' || phase.step === 'following'
  const result = phase.step === 'done' ? phase.detail?.row : undefined

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className={ACTION_ICON[action]} />
        {t(`action.${action}.title`, { name: row.name })}
      </DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
        <Line icon="ri-price-tag-3-line" label={t('col.name')}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <ToolLogo tool={row.tool} />
            <Typography variant="body2" fontWeight={600}>{row.name}</Typography>
          </Box>
        </Line>
        <Line icon="ri-shapes-line" label={t('col.kind')}><Typography variant="body2">{t(`kind.${row.kind}`)}</Typography></Line>
        <Line icon="ri-stack-line" label={t('col.namespace')}><Typography variant="body2">{row.namespace}</Typography></Line>
        <Alert severity="info" sx={{ mt: 1 }}>{t(`action.${action}.explain.${row.tool}`)}</Alert>
        {busy && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, mt: 1 }}>
            <CircularProgress size={18} />
            <Typography variant="body2">{t(`action.${action}.running`)}</Typography>
          </Box>
        )}
        {phase.step === 'done' && (
          <Alert severity={phase.timedOut ? 'warning' : 'success'} sx={{ mt: 1 }}>
            {t(phase.timedOut ? 'action.timedOut' : `action.${action}.done`)}
          </Alert>
        )}
        {result && (
          <Line icon="ri-pulse-line" label={t('state')}>
            <Box sx={{ display: 'flex', gap: 1 }}>
              {result.sync !== 'none' && <Chip size="small" variant="outlined" color={syncColor(result.sync)} label={t(`sync.${result.sync}`)} />}
              {result.health !== 'none' && <Chip size="small" variant="outlined" color={healthColor(result.health)} label={t(`health.${result.health}`)} />}
            </Box>
          </Line>
        )}
        {phase.step === 'failed' && <Alert severity="error" sx={{ mt: 1 }}>{t(`actionError.${actionErrorKey(phase.code)}`)}</Alert>}
      </DialogContent>
      <DialogActions>
        {phase.step === 'confirm' ? (
          <>
            <Button onClick={onClose}>{tc('cancel')}</Button>
            <Button variant="contained" onClick={confirm} startIcon={<i className={ACTION_ICON[action]} />}>{t(`action.${action}.confirm`)}</Button>
          </>
        ) : (
          <Button onClick={onClose} disabled={busy}>{tc('close')}</Button>
        )}
      </DialogActions>
    </Dialog>
  )
}

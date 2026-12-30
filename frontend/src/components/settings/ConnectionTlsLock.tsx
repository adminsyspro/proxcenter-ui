'use client'

// The lock next to a PVE/PBS connection name (roadmap#226): open and in the
// warning colour when ProxCenter does not verify its certificate, closed and
// grey when it does. A click opens the certificate window: confirm a not
// verified (or changed) certificate, or read what is trusted.

import { useCallback, useState } from 'react'

import { useLocale, useTranslations } from 'next-intl'
import { IconButton, Tooltip } from '@mui/material'

import TlsTrustDialog, { type CurrentTrustView, type TlsDialogState } from './TlsTrustDialog'
import type { TlsConfirmationView } from '@/lib/connections/tlsTrustService'

export type ConnectionTlsRow = {
  id: string
  name: string
  type: string
  insecureTLS?: boolean
  tlsTrustKind?: string | null
  tlsTrustFingerprint?: string | null
  tlsConfirmedBy?: string | null
  tlsConfirmedAt?: string | null
}

type StatusAnswer =
  | { status: 'verified'; current: CurrentTrustView }
  | { status: 'system' }
  | { status: 'insecure' | 'changed'; current: CurrentTrustView | null; confirmation: TlsConfirmationView | null; systemTrusted: boolean }

/** The dialog state for an answer of GET/POST /api/v1/connections/[id]/tls. */
export function dialogStateOf(answer: StatusAnswer): TlsDialogState {
  if (answer.status === 'verified') return { status: 'verified', current: answer.current }
  if (answer.status === 'system') return { status: 'system' }
  if (answer.systemTrusted || !answer.confirmation) return { status: 'systemAvailable' }
  return { status: 'confirm', view: answer.confirmation, current: answer.current, changed: answer.status === 'changed' }
}

/** "5C:B6:…:BD:4F" */
export function shortFingerprint(fp: string | null | undefined): string {
  const parts = (fp || '').split(':')
  return parts.length > 4 ? `${parts.slice(0, 2).join(':')}:…:${parts.slice(-2).join(':')}` : fp || ''
}

async function readJson(res: Response) {
  const body = await res.json().catch(() => null)
  if (!res.ok && res.status !== 409) throw new Error(body?.error || `HTTP ${res.status}`)
  return { status: res.status, body }
}

export default function ConnectionTlsLock({ connection, onChanged }: { connection: ConnectionTlsRow; onChanged?: () => void }) {
  const t = useTranslations('connectionTls')
  const locale = useLocale()
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<TlsDialogState>({ status: 'loading' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const url = `/api/v1/connections/${encodeURIComponent(connection.id)}/tls`

  const load = useCallback(async () => {
    setState({ status: 'loading' })
    setError(null)
    try {
      const { body } = await readJson(await fetch(url))
      setState(dialogStateOf(body.data))
    } catch (e: any) {
      setState({ status: 'error', error: e?.message || String(e) })
    }
  }, [url])

  if (connection.type !== 'pve' && connection.type !== 'pbs') return null

  const unverified = !!connection.insecureTLS
  const tooltip = unverified
    ? t('lockOpenTooltip')
    : connection.tlsTrustKind
      ? [
          connection.tlsTrustKind === 'cluster_ca' ? t('lockTooltipAuthority') : t('lockTooltipCertificate'),
          `SHA-256 ${shortFingerprint(connection.tlsTrustFingerprint)}`,
          connection.tlsConfirmedBy
            ? t('confirmedBy', { who: connection.tlsConfirmedBy, date: connection.tlsConfirmedAt ? new Date(connection.tlsConfirmedAt).toLocaleDateString(locale) : '' })
            : null,
        ].filter(Boolean).join('\n')
      : t('lockTooltipSystem')

  const confirm = async (fingerprint: string | null) => {
    setBusy(true)
    setError(null)
    try {
      const { status, body } = await readJson(await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fingerprint ? { fingerprint } : {}),
      }))
      if (status === 409 && body?.tls) {
        // The certificate changed between the read and the confirmation.
        setState({ status: 'confirm', view: body.tls, changed: true })
        setError(t('changedMeanwhile'))
        return
      }
      setOpen(false)
      onChanged?.()
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Tooltip title={<span style={{ whiteSpace: 'pre-line' }}>{tooltip}</span>}>
        <IconButton
          size='small'
          aria-label={unverified ? t('lockOpenTooltip') : t('lockClosedLabel')}
          onClick={e => {
            e.stopPropagation()
            setOpen(true)
            void load()
          }}
          sx={{ p: 0.25, color: unverified ? 'warning.main' : 'text.secondary' }}
        >
          <i className={unverified ? 'ri-lock-unlock-line' : 'ri-lock-line'} style={{ fontSize: 15 }} />
        </IconButton>
      </Tooltip>
      {open && (
        <TlsTrustDialog
          open={open}
          subject={connection.name}
          kind={connection.type as 'pve' | 'pbs'}
          isNew={false}
          state={state}
          busy={busy}
          error={error}
          onConfirm={confirm}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

'use client'

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Box } from '@mui/material'
import { useTranslations } from 'next-intl'

/** The refusals of a user acting as itself, each with its own message. */
const ACTING_AS_REFUSALS = new Set(['impersonation_off', 'bindings_failed', 'too_many_namespaces', 'no_rights'])

/** As the orchestrator lists them (internal/kubeconsole Allowed). */
export const KUBECTL_COMMANDS = [
  'get', 'describe', 'logs', 'top', 'explain', 'events', 'api-resources', 'api-versions', 'version',
  'auth can-i', 'auth whoami', 'rollout', 'scale', 'cordon', 'uncordon', 'label', 'annotate', 'delete',
]

const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
/** Lines kept in the history of the arrow keys. */
const HISTORY = 100

interface Entry {
  id: number
  command: string
  output?: string
  exitCode?: number
  truncated?: boolean
  timedOut?: boolean
  /** A refusal before running, or the console could not be reached. */
  refused?: string
  /** The console's own text (help): wrapped, unlike a command's output. */
  note?: string
  running?: boolean
}

/**
 * A cluster's kubectl console, in a console window: one line at a time, run
 * by the orchestrator (POST /api/v1/k8s/clusters/[id]/kubectl). Not a shell:
 * `clear` and `help` are its own, the arrows go through the lines typed.
 * It takes the keyboard only in the window in front (`active`).
 */
export default function KubectlTerminal({ clusterId, clusterName, namespace, active, onReady }: {
  clusterId: string
  clusterName: string
  namespace?: string
  active: boolean
  onReady: () => void
}) {
  const t = useTranslations('consoleWindows.kubectl')
  const [entries, setEntries] = useState<Entry[]>([])
  const [line, setLine] = useState('')
  const [history, setHistory] = useState<string[]>([])
  const [cursor, setCursor] = useState<number | null>(null)
  const nextId = useRef(1)
  const input = useRef<HTMLInputElement>(null)
  const end = useRef<HTMLDivElement>(null)
  const running = entries.some(e => e.running)

  useEffect(onReady, [onReady])
  useEffect(() => {
    if (active && !running) input.current?.focus({ preventScroll: true })
  }, [active, running])
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'end' })
  }, [entries])

  // Why a line did not run: the orchestrator's message, or, acting as the user
  // (relay/actAs), why the cluster does not let it.
  const refusal = useCallback((status: number, body: { error?: unknown; message?: unknown } | null): string => {
    if (typeof body?.message === 'string' && body.message) return body.message
    if (typeof body?.error === 'string' && ACTING_AS_REFUSALS.has(body.error)) return t(`refused.${body.error}`)
    return t(status === 403 ? 'forbidden' : 'failed')
  }, [t])

  const run = useCallback(async (command: string) => {
    const id = nextId.current++
    setEntries(list => [...list, { id, command, running: true }])
    const done = (patch: Partial<Entry>) => setEntries(list => list.map(e => (e.id === id ? { ...e, ...patch, running: false } : e)))
    try {
      const res = await fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/kubectl`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command, ...(namespace ? { namespace } : {}) }),
      })
      const body = await res.json().catch(() => null)
      if (res.ok && typeof body?.output === 'string') {
        done({ output: body.output, exitCode: body.exitCode, truncated: body.truncated, timedOut: body.timedOut })
      } else {
        done({ refused: refusal(res.status, body) })
      }
    } catch {
      done({ refused: t('unreachable') })
    }
  }, [clusterId, namespace, t, refusal])

  const submit = () => {
    const command = line.trim()
    setLine('')
    setCursor(null)
    if (!command) return
    setHistory(h => [...h.filter(x => x !== command), command].slice(-HISTORY))
    if (command === 'clear') {
      setEntries([])
      return
    }
    if (command === 'help') {
      const id = nextId.current++
      setEntries(list => [...list, { id, command, note: t('helpText', { commands: KUBECTL_COMMANDS.join(', ') }) }])
      return
    }
    void run(command.replace(/^kubectl\s+/, ''))
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      if (!running) submit()
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (history.length === 0) return
      e.preventDefault()
      const at = cursor ?? history.length
      const next = e.key === 'ArrowUp' ? Math.max(0, at - 1) : at + 1
      if (next >= history.length) {
        setCursor(null)
        setLine('')
      } else {
        setCursor(next)
        setLine(history[next])
      }
    } else if (e.key === 'l' && e.ctrlKey) {
      e.preventDefault()
      setEntries([])
    }
  }

  const prompt = (
    <Box component='span' sx={{ color: 'success.light', userSelect: 'none' }}>
      {namespace ? `${namespace} ` : ''}
      <Box component='span' sx={{ color: 'grey.500' }}>$</Box> kubectl{' '}
    </Box>
  )

  return (
    <Box
      data-testid='kubectl-terminal'
      onMouseUp={() => {
        // A click focuses the line, unless it ends a text selection to copy.
        if (!window.getSelection()?.toString()) input.current?.focus({ preventScroll: true })
      }}
      sx={{ position: 'absolute', inset: 0, overflow: 'auto', p: 1.5, color: 'grey.300', fontFamily: MONO, fontSize: 13, lineHeight: 1.5, cursor: 'text' }}
    >
      <Box sx={{ color: 'grey.500', mb: 1, whiteSpace: 'pre-wrap' }}>
        {t('welcome', { cluster: clusterName, namespace: namespace || 'default' })}
      </Box>
      {entries.map(e => (
        <Box key={e.id} data-testid='kubectl-entry' sx={{ mb: 1 }}>
          <Box sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{prompt}{e.command}</Box>
          {e.running && <Box sx={{ color: 'grey.500' }}>{t('running')}</Box>}
          {e.output !== undefined && e.output !== '' && (
            <Box component='pre' sx={{ m: 0, fontFamily: 'inherit', whiteSpace: 'pre', color: e.exitCode && !e.truncated && !e.timedOut ? 'error.light' : 'inherit' }}>{e.output}</Box>
          )}
          {e.note && <Box sx={{ color: 'grey.400', whiteSpace: 'pre-wrap' }}>{e.note}</Box>}
          {e.refused && <Box sx={{ color: 'error.light', whiteSpace: 'pre-wrap' }}>{e.refused}</Box>}
          {(e.truncated || e.timedOut) && (
            <Box sx={{ color: 'warning.light' }}>{e.timedOut ? t('timedOut') : t('truncated')}</Box>
          )}
        </Box>
      ))}
      <Box sx={{ display: 'flex', alignItems: 'baseline' }}>
        <Box sx={{ flexShrink: 0, whiteSpace: 'pre' }}>{prompt}</Box>
        <Box
          component='input'
          ref={input}
          value={line}
          disabled={running}
          onChange={e => setLine((e.target as HTMLInputElement).value)}
          onKeyDown={onKeyDown}
          spellCheck={false}
          autoComplete='off'
          aria-label={t('inputLabel', { cluster: clusterName })}
          sx={{ flex: 1, minWidth: 0, bgcolor: 'transparent', border: 0, outline: 0, p: 0, color: 'grey.100', font: 'inherit', caretColor: 'currentColor' }}
        />
      </Box>
      <div ref={end} />
    </Box>
  )
}

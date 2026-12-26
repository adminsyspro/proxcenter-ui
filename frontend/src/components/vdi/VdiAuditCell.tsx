'use client'

import { useRef } from 'react'

import { useTranslations } from 'next-intl'
import { Box, Tooltip, Typography } from '@mui/material'

import { vdiAuditText } from './auditText'

interface Row { action: string; error_message?: string | null; details?: unknown }

type Translate = ReturnType<typeof useTranslations>

export const hasVdiDetails = (row: Row): boolean => row.action.startsWith('vdi.') && !!row.details

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null && !Array.isArray(value)

/** One line for each detail: those of the test of a domain, spread out, would not fit a screen. */
function linesOf(t: Translate, details: unknown): string[] {
  const label = (key: string) => (t.has(`vdi.audit.details.${key}` as any) ? t(`vdi.audit.details.${key}` as any) : key)
  const line = (key: string, value: unknown) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`
  try {
    const read = typeof details === 'string' ? JSON.parse(details) : details
    return Object.entries(read as object).flatMap(([key, value]) => (isObject(value) ? Object.entries(value).map(([k, v]) => line(`${key}.${k}`, v)) : [line(label(key), value)]))
  } catch {
    return [String(details)]
  }
}

/**
 * A VDI row in the audit log (roadmap#285): a refusal in words, else what the row
 * holds; on hover or focus the code and the details, which say what to repair.
 * `tabIndex` is that of the grid's cell: the arrows lead here. Page Up and Page Down
 * scroll what does not fit, before the grid gets them.
 */
export default function VdiAuditCell({ row, tabIndex }: { row: Row; tabIndex: number }) {
  const t = useTranslations()
  const box = useRef<HTMLDivElement>(null)
  const lines = linesOf(t, row.details)
  const error = row.error_message
  const text = error ? vdiAuditText(t as any, { ...row, error_message: error }) : lines.join(', ') || '-'

  const scroll = (e: React.KeyboardEvent) => {
    const el = box.current
    if (!el || el.scrollHeight <= el.clientHeight || (e.key !== 'PageDown' && e.key !== 'PageUp')) return
    e.preventDefault()
    e.stopPropagation()
    el.scrollTop = Math.max(0, el.scrollTop + (e.key === 'PageDown' ? 0.9 : -0.9) * el.clientHeight)
  }

  return (
    <Tooltip
      describeChild slotProps={{ tooltip: { sx: { maxWidth: 440 } } }}
      title={(
        <Box ref={box} data-scroll sx={{ maxHeight: 'min(320px, 45vh)', overflowY: 'auto' }}>
          {error && text}
          <Box component='pre' sx={{ m: 0, mt: error ? 2 : 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{(error ? [error, ...lines] : lines).join('\n')}</Box>
        </Box>
      )}
    >
      <Typography variant='body2' noWrap tabIndex={tabIndex} onKeyDown={scroll} sx={{ width: '100%', cursor: 'help', ...(error ? { color: 'error.main' } : { opacity: 0.7 }) }}>{text}</Typography>
    </Tooltip>
  )
}

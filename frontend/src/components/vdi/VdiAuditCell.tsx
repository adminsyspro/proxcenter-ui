'use client'

import { useTranslations } from 'next-intl'
import { Box, Tooltip, Typography } from '@mui/material'

import { vdiAuditText } from './auditText'

interface Row { action: string; error_message?: string | null; details?: unknown }

export const hasVdiDetails = (row: Row): boolean => row.action.startsWith('vdi.') && !!row.error_message && !!row.details

/** One line for each detail: those of the test of a domain, spread out, would not fit a screen. */
function written(details: unknown): string {
  try {
    const read = typeof details === 'string' ? JSON.parse(details) : details
    return Object.entries(read as object).map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join('\n')
  } catch {
    return String(details)
  }
}

/**
 * A VDI refusal in the audit log (roadmap#285): in words, then on hover or focus
 * the code and the details, which say what to repair. `tabIndex` is that of the
 * grid's cell: the arrows lead here.
 */
export default function VdiAuditCell({ row, tabIndex }: { row: Row; tabIndex: number }) {
  const t = useTranslations()
  const text = vdiAuditText(t as any, { ...row, error_message: row.error_message ?? '' })

  return (
    <Tooltip
      describeChild slotProps={{ tooltip: { sx: { maxWidth: 440 } } }}
      title={<>
        {text}
        <Box component='pre' sx={{ m: 0, mt: 2, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{`${row.error_message}\n${written(row.details)}`}</Box>
      </>}
    >
      <Typography variant='body2' noWrap tabIndex={tabIndex} sx={{ width: '100%', color: 'error.main', cursor: 'help' }}>{text}</Typography>
    </Tooltip>
  )
}

'use client'

import type { ReactNode } from 'react'

import { Box, Tooltip, Typography } from '@mui/material'

import { signalSx } from './PortalFields'

/** The rows of the VDI tables take one line, headers included: what has no room is cut, and read whole under the pointer. */
export const ROWS_SX = { tableLayout: 'fixed', '& .MuiTableCell-head': { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } } as const

/** What a cell says first: whole beside a note, that is cut before it. */
export const MAIN_SX = { flexShrink: 0, maxWidth: '100%' } as const

/** The things a cell says, side by side. */
export function OneLine({ children }: { children: ReactNode }) {
  return <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>{children}</Box>
}

export interface CellNote {
  text: string
  /** What it means or what to do. */
  help?: string | null
}

/** What else is to be said in a cell, after the rest of it. The keyboard reaches it: it may be cut. */
export function CellNotes({ notes, tone }: { notes: CellNote[]; tone?: 'warning' }) {
  if (notes.length === 0) return null
  return (
    <Tooltip describeChild title={notes.map(({ text, help }) => <div key={text}>{help ? `${text}. ${help}` : text}</div>)}>
      <Typography variant='caption' noWrap tabIndex={0} sx={tone ? signalSx(tone) : { color: 'text.secondary' }}>
        {notes.map(({ text }) => <span key={text}>{' · '}<span>{text}</span></span>)}
      </Typography>
    </Tooltip>
  )
}

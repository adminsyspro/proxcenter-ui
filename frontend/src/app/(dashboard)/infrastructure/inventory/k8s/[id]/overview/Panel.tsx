'use client'
import type { ReactNode } from 'react'
import { Box, Typography } from '@mui/material'

/** A block of the overview: the app's paper surface, an uppercase title, then its content. */
export function Panel({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 'var(--proxcenter-card-radius)', bgcolor: 'background.paper', p: 2, display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
        <Typography noWrap sx={{ fontSize: '0.8125rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.4, opacity: 0.8 }}>{title}</Typography>
        {aside}
      </Box>
      {children}
    </Box>
  )
}

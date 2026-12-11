'use client'

import type { ReactNode } from 'react'

import { Stack, Typography } from '@mui/material'

interface Props {
  icon: string
  title: string
  /** Chips on the right: the gist of the card. */
  summary?: ReactNode
  /** Controls on the far right. */
  actions?: ReactNode
}

/** The title line of a My vDC card: icon, title, then its gist and its controls on the right. */
export default function MyCardHeader({ icon, title, summary, actions }: Props) {
  return (
    <Stack direction="row" alignItems="center" spacing={1.5} sx={{ mb: 1.5, minHeight: 30 }}>
      <Stack direction="row" alignItems="center" spacing={1} sx={{ flex: 1, minWidth: 0 }}>
        <i className={icon} />
        <Typography variant="subtitle1" fontWeight={600} noWrap>{title}</Typography>
      </Stack>
      {summary && <Stack direction="row" spacing={0.75} alignItems="center">{summary}</Stack>}
      {actions && <Stack direction="row" spacing={1} alignItems="center">{actions}</Stack>}
    </Stack>
  )
}

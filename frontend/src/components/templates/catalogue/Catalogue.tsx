'use client'

import { useCallback, useState, type ReactNode } from 'react'

import { Box, ButtonBase, Typography, useMediaQuery } from '@mui/material'
import { alpha } from '@mui/material/styles'

import SideSheet from './SideSheet'
import { useCatalogueView } from './useCatalogueView'

/** Below, the sheet has no room beside the list: it opens over it. */
const NARROW = '(max-width:899.95px)'

export interface ListEntry { logo: ReactNode; title: string; subtitle: string; /** What calls for attention, on the right. */ mark?: ReactNode }

interface Props<T> {
  /** Names the list. */
  label: string
  items: T[]
  keyOf: (item: T) => string
  entryOf: (item: T) => ListEntry
  sheet: (item: T) => ReactNode
  /** Its rows open the sheet of their entry. */
  table: (open: (item: T) => void) => ReactNode
}

/** Entries as a list with the sheet of one of them beside it, or as a table whose rows open that sheet. */
export default function Catalogue<T>({ label, items, keyOf, entryOf, sheet, table }: Props<T>) {
  const { view } = useCatalogueView()
  const narrow = useMediaQuery(NARROW)
  const [key, setKey] = useState<string | null>(null)
  /** What the list shows without a choice. */
  const [shown, setShown] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const beside = view === 'list' && !narrow
  const picked = items.find(i => keyOf(i) === key)
  // An entry that went away takes its sheet along: it does not open again if the entry comes back.
  if (open && (beside || !picked)) setOpen(false)
  const close = useCallback(() => setOpen(false), [])
  const pick = (item: T) => {
    setKey(keyOf(item))
    if (!beside) setOpen(true)
  }
  const current = picked ?? items.find(i => keyOf(i) === shown) ?? items[0]
  // The one shown stays shown: an entry that comes first meanwhile does not take its place.
  if (current && keyOf(current) !== shown) setShown(keyOf(current))

  const list = (
    <Box component='ul' aria-label={label} sx={{ listStyle: 'none', m: 0, p: 2, minWidth: 0, overflowY: 'auto', ...(beside && { borderRight: 1, borderColor: 'divider' }) }}>
      {items.map(item => {
        const { logo, title, subtitle, mark } = entryOf(item)
        const chosen = beside && item === current

        return (
          <li key={keyOf(item)}>
            <ButtonBase
              onClick={() => pick(item)} aria-current={chosen || undefined}
              sx={{
                width: '100%', justifyContent: 'flex-start', textAlign: 'left', gap: 3, px: 3, py: 2.75, borderRadius: 1,
                bgcolor: chosen ? theme => alpha(theme.palette.primary.main, 0.12) : undefined,
                '&:hover': { bgcolor: chosen ? undefined : 'action.hover' },
                '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 },
              }}
            >
              <Box sx={{ width: 24, height: 24, flexShrink: 0, display: 'grid', placeItems: 'center' }}>{logo}</Box>
              <Box sx={{ minWidth: 0, flex: 1 }}>
                <Typography variant='body2' noWrap title={title} sx={{ fontWeight: 600, color: 'text.primary' }}>{title}</Typography>
                <Typography variant='body2' noWrap title={subtitle} sx={{ color: 'text.secondary' }}>{subtitle}</Typography>
              </Box>
              {mark}
            </ButtonBase>
          </li>
        )
      })}
    </Box>
  )

  if (beside) {
    return (
      <Box sx={{ flex: 1, display: 'grid', gridTemplateColumns: '290px minmax(0, 1fr)', minHeight: 0 }}>
        {list}
        <Box sx={{ p: 5.5, minWidth: 0, overflowY: 'auto' }}>{current && <Box key={keyOf(current)}>{sheet(current)}</Box>}</Box>
      </Box>
    )
  }

  return (
    <>
      {view === 'table' ? <Box sx={{ overflowX: 'auto' }}>{table(pick)}</Box> : list}
      <SideSheet open={open && !!picked} onClose={close}>{picked && sheet(picked)}</SideSheet>
    </>
  )
}

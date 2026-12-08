'use client'
import { useState, type ReactNode } from 'react'
import { Box, Divider, IconButton, List, ListItemButton, ListItemIcon, ListItemText, ListSubheader, Tooltip } from '@mui/material'
import { useTranslations } from 'next-intl'

/** One entry of the explorer menu: a view, or a page elsewhere when it has an href. */
export interface NavEntry {
  id: string
  label: string
  icon: ReactNode
  href?: string
  /** Shown at the right of the label (a count). */
  trailing?: ReactNode
}

export interface NavGroup {
  id: string
  title: string
  entries: NavEntry[]
}

/** Where the browser remembers that the menu is folded, for every cluster. */
export const NAV_COLLAPSED_KEY = 'proxcenter.k8s.explorerNavCollapsed'

const OPEN_WIDTH = 220
const FOLDED_WIDTH = 52

function readFolded(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(NAV_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

function saveFolded(folded: boolean): void {
  try {
    window.localStorage.setItem(NAV_COLLAPSED_KEY, folded ? '1' : '0')
  } catch {
    /* storage refused (private mode): the menu still folds for this visit */
  }
}

function Item({ entry, selected, folded, indent, onPick }: {
  entry: NavEntry
  selected: boolean
  folded: boolean
  indent?: boolean
  onPick: (id: string) => void
}) {
  const link = entry.href ? { component: 'a' as const, href: entry.href } : { onClick: () => onPick(entry.id) }
  const button = (
    <ListItemButton
      {...link}
      selected={selected}
      aria-label={folded ? entry.label : undefined}
      sx={folded ? { justifyContent: 'center', px: 0 } : { pl: indent ? 2.5 : 2 }}
    >
      <ListItemIcon sx={{ minWidth: folded ? 0 : 30, justifyContent: 'center' }}>{entry.icon}</ListItemIcon>
      {!folded && <ListItemText primary={entry.label} />}
      {!folded && entry.trailing !== undefined && (
        <Box component="span" sx={{ ml: 1, color: 'text.secondary', fontSize: '0.8rem', fontVariantNumeric: 'tabular-nums' }}>{entry.trailing}</Box>
      )}
    </ListItemButton>
  )
  // Folded, the label shows on hover.
  return folded ? <Tooltip title={entry.label} placement="right">{button}</Tooltip> : button
}

/**
 * The menu of a cluster's explorer: the views on top, then the resource kinds by
 * group. It folds to its icons; the choice is kept in the browser.
 */
export function ExplorerNav({ top, groups, view, onPick, foldable = true, width = OPEN_WIDTH }: {
  top: NavEntry[]
  groups: NavGroup[]
  view: string
  onPick: (id: string) => void
  /** False for a menu inside a view (the custom resources): no fold button, always open. */
  foldable?: boolean
  width?: number
}) {
  const t = useTranslations('kubernetes.explorer.nav')
  const [storedFolded, setFolded] = useState(readFolded)
  const folded = foldable && storedFolded
  const toggle = () => setFolded(f => {
    saveFolded(!f)
    return !f
  })

  return (
    <Box
      component="nav"
      data-collapsed={folded}
      // Folded, the scrollbar's room is kept on both sides so the icons stay centred.
      style={folded ? { scrollbarGutter: 'stable both-edges' } : undefined}
      sx={{ width: folded ? FOLDED_WIDTH : width, flexShrink: 0, borderRight: 1, borderColor: 'divider', overflowY: 'auto', overflowX: 'hidden', transition: 'width 150ms' }}
    >
      {foldable && (
        <Box sx={{ display: 'flex', justifyContent: folded ? 'center' : 'flex-end', px: 0.5, py: 0.25 }}>
          <Tooltip title={folded ? t('expand') : t('collapse')} placement="right">
            <IconButton size="small" onClick={toggle} aria-label={folded ? t('expand') : t('collapse')}>
              <i className={folded ? 'ri-menu-unfold-line' : 'ri-menu-fold-line'} style={{ fontSize: 17 }} />
            </IconButton>
          </Tooltip>
        </Box>
      )}
      <List dense disablePadding>
        {top.map(e => <Item key={e.id} entry={e} selected={view === e.id} folded={folded} onPick={onPick} />)}
        {groups.map(g => (
          <li key={g.id}>
            <ul style={{ padding: 0, listStyle: 'none', margin: 0 }}>
              {folded ? (
                <Divider sx={{ my: 0.5 }} />
              ) : (
                <ListSubheader
                  disableSticky
                  sx={{ lineHeight: '2rem', fontSize: '0.7rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.4, borderTop: '1px solid', borderColor: 'divider', mt: 0.5 }}
                >
                  {g.title}
                </ListSubheader>
              )}
              {g.entries.map(e => <Item key={e.id} entry={e} selected={view === e.id} folded={folded} indent onPick={onPick} />)}
            </ul>
          </li>
        ))}
      </List>
    </Box>
  )
}

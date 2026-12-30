'use client'

import { useEffect, useRef } from 'react'

import { Box, Button, IconButton, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { useTranslations } from 'next-intl'

import { useIsVdcTenant } from '@/hooks/useIsVdcTenant'
import type { ConsoleWin, ConsoleWindowsAction } from '@/lib/console/windows'

import { consoleTitle, protocolLabel } from './ConsoleWindow'

/** A window's place in the overview, already scaled: its label goes under it. */
export interface OverviewTile {
  win: ConsoleWin
  x: number
  y: number
  w: number
  h: number
}

interface Props {
  tiles: OverviewTile[]
  /** Height of the task bar: the blur stops above it. */
  bottomInset: number
  dispatch: (a: ConsoleWindowsAction) => void
}

/**
 * The blur behind the overview, and each console's label under its window
 * (the windows themselves are moved and scaled by ConsoleWindow). A click on
 * the blur or Escape closes the overview and changes nothing else. A button
 * at the top closes every console at once.
 */
export default function ConsoleOverview({ tiles, bottomInset, dispatch }: Props) {
  const t = useTranslations('consoleWindows')
  const hideHost = useIsVdcTenant()
  const veil = useRef<HTMLDivElement>(null)
  const close = () => dispatch({ type: 'overview', open: false })

  // The keyboard leaves the consoles (a focused frame would keep Escape to itself).
  useEffect(() => {
    veil.current?.focus({ preventScroll: true })
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dispatch({ type: 'overview', open: false })
    }

    document.addEventListener('keydown', onKey)

    return () => document.removeEventListener('keydown', onKey)
  }, [dispatch])

  return (
    <>
      <Box
        ref={veil}
        data-testid='console-overview'
        tabIndex={-1}
        onClick={close}
        sx={theme => ({
          position: 'absolute', top: 0, left: 0, right: 0, bottom: bottomInset, zIndex: 0, pointerEvents: 'auto', outline: 'none',
          backdropFilter: 'blur(8px)', bgcolor: alpha(theme.palette.background.default, 0.6),
        })}
      />
      <Button
        size='small'
        variant='outlined'
        color='inherit'
        startIcon={<i className='ri-close-circle-line' aria-hidden />}
        onClick={() => dispatch({ type: 'closeAll' })}
        sx={{ position: 'absolute', top: 16, right: 32, zIndex: tiles.length + 2, pointerEvents: 'auto', bgcolor: 'background.paper' }}
      >
        {t('closeAll')}
      </Button>
      {tiles.map(({ win, x, y, w, h }) => {
        const title = consoleTitle(win)

        return (
          <Box
            key={win.key}
            data-testid={`console-overview-label-${win.key}`}
            onClick={() => {
              dispatch({ type: 'focus', key: win.key })
              close()
            }}
            sx={{
              position: 'absolute', left: x, top: y + h + 4, width: w, zIndex: tiles.length + 2, pointerEvents: 'auto',
              display: 'flex', alignItems: 'center', gap: 1, cursor: 'pointer', minWidth: 0,
            }}
          >
            <Typography variant='body2' noWrap sx={{ fontWeight: 600, minWidth: 0 }}>{title}</Typography>
            <Typography variant='caption' noWrap sx={{ color: 'text.secondary', minWidth: 0 }}>{protocolLabel(win, hideHost)}</Typography>
            <IconButton
              size='small'
              aria-label={`${t('close')} ${title}`}
              onClick={e => {
                e.stopPropagation()
                dispatch({ type: 'close', key: win.key })
              }}
              sx={{ ml: 'auto', p: 0.25, flexShrink: 0 }}
            >
              <i className='ri-close-line' style={{ fontSize: 14 }} aria-hidden />
            </IconButton>
          </Box>
        )
      })}
    </>
  )
}

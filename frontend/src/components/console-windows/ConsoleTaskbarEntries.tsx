'use client'

import { useRef, type SyntheticEvent, type WheelEvent } from 'react'

import { Box, ButtonBase, IconButton, Tooltip, Typography } from '@mui/material'
import { useTheme } from '@mui/material/styles'
import { useTranslations } from 'next-intl'

import { GuestGlyph } from '@/components/ui/glyphs'
import { useIsVdcTenant } from '@/hooks/useIsVdcTenant'
import { frontWindow } from '@/lib/console/windows'

import { consoleTitle, protocolLabel } from './ConsoleWindow'
import { useConsoleWindows } from './ConsoleWindowsProvider'

/** The task bar's header unfolds the task panel on a click: nothing here may reach it. */
const keep = (e: SyntheticEvent) => e.stopPropagation()

/**
 * The open consoles in the task bar, after the task counters: the overview
 * button, then one entry per console like a desktop task bar. A click raises
 * a window, minimizes the one in front or restores a minimized one. With more
 * consoles than room, the entries scroll sideways (the wheel too).
 */
export default function ConsoleTaskbarEntries() {
  const t = useTranslations('consoleWindows')
  const hideHost = useIsVdcTenant()
  const theme = useTheme()
  const { state, dispatch } = useConsoleWindows()
  const strip = useRef<HTMLDivElement>(null)

  if (state.windows.length === 0) return null
  const front = frontWindow(state)?.key

  const onWheel = (e: WheelEvent<HTMLDivElement>) => {
    const el = strip.current

    if (el && Math.abs(e.deltaY) > Math.abs(e.deltaX)) el.scrollLeft += e.deltaY
  }

  return (
    <Box
      className='console-taskbar-entries'
      onClick={keep}
      onMouseDown={keep}
      onDoubleClick={keep}
      sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flex: '1 1 0', minWidth: 0 }}
    >
      <Box sx={{ width: '1px', height: 18, bgcolor: 'divider', flexShrink: 0, mx: 0.5 }} />
      <Tooltip title={t('overview')}>
        <IconButton
          size='small'
          aria-label={t('overview')}
          aria-pressed={state.overview}
          onClick={() => dispatch({ type: 'overview', open: !state.overview })}
          sx={{ p: 0.25, flexShrink: 0, color: state.overview ? 'primary.main' : 'inherit' }}
        >
          <i className='ri-layout-grid-line' style={{ fontSize: 16 }} aria-hidden />
        </IconButton>
      </Tooltip>
      <Box
        ref={strip}
        role='toolbar'
        aria-label={t('bar')}
        onWheel={onWheel}
        sx={{
          display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, flex: 1, overflowX: 'auto', overflowY: 'hidden',
          scrollbarWidth: 'none', '&::-webkit-scrollbar': { display: 'none' },
          maskImage: 'linear-gradient(to right, #000 calc(100% - 24px), transparent)',
        }}
      >
        {state.windows.map(w => {
          const title = consoleTitle(w)
          const active = w.key === front

          return (
            <Box
              key={w.key}
              sx={{
                display: 'flex', alignItems: 'center', flexShrink: 0, height: 22, borderRadius: 1, border: '1px solid',
                borderColor: active ? 'primary.main' : 'divider', bgcolor: active ? 'action.selected' : 'transparent',
                '&:hover': { borderColor: 'primary.main' },
              }}
            >
              <Tooltip title={protocolLabel(w, hideHost)} describeChild>
                <ButtonBase
                  aria-label={title}
                  aria-pressed={active}
                  // ConsoleWindow gives this entry the focus a minimized console must not keep.
                  data-console-entry={w.key}
                  onClick={() => dispatch({ type: 'toggle', key: w.key, now: Date.now() })}
                  sx={{ height: '100%', display: 'flex', alignItems: 'center', gap: 0.75, pl: 0.75, pr: 0.25, maxWidth: 200, borderRadius: 1 }}
                >
                  <GuestGlyph type={w.type} status={w.status} dotBorder={theme.palette.background.paper} />
                  <Typography
                    variant='caption'
                    noWrap
                    sx={{ fontSize: '0.75rem', color: w.minimized ? 'text.secondary' : 'text.primary', fontStyle: w.minimized ? 'italic' : 'normal' }}
                  >
                    {title}
                  </Typography>
                </ButtonBase>
              </Tooltip>
              <IconButton size='small' aria-label={t('close')} onClick={() => dispatch({ type: 'close', key: w.key })} sx={{ p: 0.125, mr: 0.25 }}>
                <i className='ri-close-line' style={{ fontSize: 13 }} aria-hidden />
              </IconButton>
            </Box>
          )
        })}
      </Box>
    </Box>
  )
}

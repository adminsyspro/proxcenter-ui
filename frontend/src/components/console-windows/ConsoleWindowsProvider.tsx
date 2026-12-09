'use client'

import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useState, type ReactNode } from 'react'

import { Box } from '@mui/material'
import { useSession } from 'next-auth/react'

import {
  CONNECT_SLOT_TIMEOUT_MS,
  consoleWindows,
  frontWindow,
  initialConsoleWindows,
  openConsolePopup,
  ranks,
  type ConsoleTarget,
  type ConsoleWin,
  type ConsoleWindowsAction,
  type ConsoleWindowsState,
} from '@/lib/console/windows'
import { useIsVdcTenant } from '@/hooks/useIsVdcTenant'
import { fitInto, overviewGrid } from '@/lib/console/overviewLayout'
import { DEMO_CONSOLES_SEEDED_KEY, DEMO_CONSOLE_WINDOWS, isDemoConsoles } from '@/lib/console/demoConsoles'
import { loadConsoleWindows, saveConsoleWindows } from '@/lib/console/windowsStorage'

import ConsoleOverview, { type OverviewTile } from './ConsoleOverview'
import ConsoleWindow, { type ConsoleThumb } from './ConsoleWindow'

/** Above the sidebar (1100), under the task bar (1200), menus and dialogs (1300). */
export const CONSOLE_LAYER_Z = 1150
/** How often minimized windows are checked for parking. */
const PARK_CHECK_MS = 30_000
/** The vertical menu's root (src/@menu/utils/menuClasses.ts, verticalNavClasses.root). */
const SIDE_MENU = '.ts-vertical-nav-root'
/** Margin around the overview grid. */
const OVERVIEW_MARGIN = 32
/** Room above the grid for the overview's close-all button. */
const OVERVIEW_TOP = 64

export interface ConsoleWindowsValue {
  state: ConsoleWindowsState
  openConsole: (t: ConsoleTarget) => void
  dispatch: (a: ConsoleWindowsAction) => void
  /** Height of the task bar, measured by it: maximized windows and the overview stop above it. */
  taskbarHeight: number
  setTaskbarHeight: (h: number) => void
}

const noop = () => {}

/** Outside the dashboard (or in a test): the console opens in its own window, as before. */
const POPUP_ONLY: ConsoleWindowsValue = {
  state: initialConsoleWindows,
  openConsole: openConsolePopup,
  dispatch: noop,
  taskbarHeight: 0,
  setTaskbarHeight: noop,
}

const ConsoleWindowsContext = createContext<ConsoleWindowsValue | null>(null)
/** Only the opener, which never changes: pages that open consoles do not render again as windows move. */
const OpenConsoleContext = createContext<((t: ConsoleTarget) => void) | null>(null)

/** The windows and their actions: for the task bar. */
export function useConsoleWindows(): ConsoleWindowsValue {
  return useContext(ConsoleWindowsContext) ?? POPUP_ONLY
}

/** Opens a guest's console: in a window of the page, or in a popup outside the dashboard. */
export function useOpenConsole(): (t: ConsoleTarget) => void {
  return useContext(OpenConsoleContext) ?? openConsolePopup
}

const browserSession = (): Storage | null => {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

/**
 * The consoles of the dashboard, each in a window of the page above whatever
 * page is shown, so a console keeps running while the user moves around.
 * Kept across a reload of the tab for the same user (visible windows
 * reconnect, one ticket request at a time per node; minimized ones wait for
 * a click), listed in the task bar (TasksFooter).
 */
export function ConsoleWindowsProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(consoleWindows, initialConsoleWindows)
  const [taskbarHeight, setTaskbarHeight] = useState(0)
  const { data: session } = useSession()
  const user = (session?.user as { id?: string } | undefined)?.id ?? null
  // Whose windows this tab holds: nothing is saved before they were read back.
  const [hydratedFor, setHydratedFor] = useState<string | null>(null)

  // Signed in: this user's windows of this tab come back once (state adjusted
  // while rendering, so the first frame already shows them). Another user
  // signed in without a reload gets theirs, never the previous user's.
  if (user && hydratedFor !== user) {
    setHydratedFor(user)
    const storage = browserSession()

    const saved = storage ? loadConsoleWindows(storage, user) : []
    // The public demo: a new tab starts with a few consoles in the task bar.
    const seed = isDemoConsoles() && saved.length === 0 && !!storage && !storage.getItem(DEMO_CONSOLES_SEEDED_KEY)

    dispatch({ type: 'restore', windows: seed ? DEMO_CONSOLE_WINDOWS : saved })
  }

  // Once seeded, the demo consoles a visitor closes stay closed in this tab.
  useEffect(() => {
    const storage = browserSession()

    if (isDemoConsoles() && hydratedFor && storage) storage.setItem(DEMO_CONSOLES_SEEDED_KEY, '1')
  }, [hydratedFor])

  useEffect(() => {
    const storage = browserSession()

    if (user && hydratedFor === user && storage) saveConsoleWindows(storage, user, state)
  }, [state, user, hydratedFor])

  // A console that never says whether it connected gives its node's slot back anyway.
  const connecting = state.windows.filter(w => w.link === 'connecting').map(w => w.key).join('|')

  useEffect(() => {
    if (!connecting) return
    const timers = connecting.split('|').map(key => setTimeout(() => dispatch({ type: 'linkUp', key }), CONNECT_SLOT_TIMEOUT_MS))

    return () => timers.forEach(clearTimeout)
  }, [connecting])

  const hasWindows = state.windows.length > 0

  useEffect(() => {
    if (!hasWindows) return
    const timer = setInterval(() => dispatch({ type: 'park', now: Date.now() }), PARK_CHECK_MS)

    return () => clearInterval(timer)
  }, [hasWindows])

  // Width of the side menu (it stays above the consoles): a maximized window
  // and the overview start right of it. Followed as the menu folds or unfolds.
  const [sideMenu, setSideMenu] = useState(0)

  useEffect(() => {
    const nav = hasWindows ? document.querySelector<HTMLElement>(SIDE_MENU) : null

    if (!nav || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setSideMenu(Math.max(0, Math.round(nav.getBoundingClientRect().right))))

    observer.observe(nav)

    return () => observer.disconnect()
  }, [hasWindows])

  const openConsole = useCallback((target: ConsoleTarget) => {
    dispatch({ type: 'open', target, viewport: { w: window.innerWidth, h: window.innerHeight } })
  }, [])

  // A vDC tenant neither chooses nor reads its hosts: its popup names none.
  const hideHost = useIsVdcTenant()
  const detach = useCallback((win: ConsoleWin) => {
    dispatch({ type: 'close', key: win.key })
    openConsolePopup(win, hideHost)
  }, [hideHost])

  const value = useMemo<ConsoleWindowsValue>(
    () => ({ state, openConsole, dispatch, taskbarHeight, setTaskbarHeight }),
    [state, openConsole, taskbarHeight]
  )

  const order = ranks(state)
  const front = frontWindow(state)?.key

  // The overview: each window moved and scaled into a cell of a grid, in stacking order.
  const thumbs = new Map<string, ConsoleThumb>()
  const tiles: OverviewTile[] = []

  if (state.overview && hasWindows) {
    const vw = window.innerWidth
    const vh = window.innerHeight
    const stacked = [...state.windows].sort((a, b) => a.z - b.z)
    const cells = overviewGrid(stacked.length, {
      x: sideMenu + OVERVIEW_MARGIN,
      y: OVERVIEW_TOP,
      w: Math.max(0, vw - sideMenu - 2 * OVERVIEW_MARGIN),
      h: Math.max(0, vh - taskbarHeight - OVERVIEW_TOP - OVERVIEW_MARGIN),
    })

    stacked.forEach((w, i) => {
      const size = w.maximized ? { w: vw - sideMenu, h: vh - taskbarHeight } : { w: w.w, h: w.h }
      const fit = fitInto(size, cells[i])

      thumbs.set(w.key, fit)
      tiles.push({ win: w, x: fit.x, y: fit.y, w: size.w * fit.scale, h: size.h * fit.scale })
    })
  }

  const pickThumb = (w: ConsoleWin) => {
    dispatch({ type: 'focus', key: w.key })
    dispatch({ type: 'overview', open: false })
  }

  return (
    <ConsoleWindowsContext.Provider value={value}>
      <OpenConsoleContext.Provider value={openConsole}>{children}</OpenConsoleContext.Provider>
      {hasWindows && (
        <Box
          data-testid='console-windows-layer'
          sx={{ position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: CONSOLE_LAYER_Z }}
        >
          {state.overview && <ConsoleOverview tiles={tiles} bottomInset={taskbarHeight} dispatch={dispatch} />}
          {state.windows.map(w => (
            <ConsoleWindow
              key={w.key}
              win={w}
              // 0 is the overview's blur, under every window.
              rank={(order.get(w.key) ?? 0) + 1}
              front={w.key === front}
              leftInset={sideMenu}
              bottomInset={taskbarHeight}
              dispatch={dispatch}
              onDetach={detach}
              thumb={thumbs.get(w.key)}
              onThumbClick={pickThumb}
            />
          ))}
        </Box>
      )}
    </ConsoleWindowsContext.Provider>
  )
}

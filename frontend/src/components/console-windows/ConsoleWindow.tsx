'use client'

import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type Ref } from 'react'

import { Box, Button, IconButton, Paper, Tooltip, Typography } from '@mui/material'
import { useTheme } from '@mui/material/styles'
import { useTranslations } from 'next-intl'

import { GuestGlyph } from '@/components/ui/glyphs'
import { useIsVdcTenant } from '@/hooks/useIsVdcTenant'
import { CONSOLE_SOURCE, HOST_SOURCE, type HostToConsole } from '@/lib/console/embed'
import { demoScreenLines, isDemoConsoles } from '@/lib/console/demoConsoles'
import { snapTarget, type Rect, type SnapHit } from '@/lib/console/snapLayouts'
import { consoleUrl, type ConsoleWin, type ConsoleWindowsAction } from '@/lib/console/windows'

import { SnapLayouts, SnapPreview } from './SnapGuide'
import KubectlTerminal from './KubectlTerminal'

const TITLE_HEIGHT = 36

/** The window's title: the guest's name once its console read it. */
export const consoleTitle = (w: Pick<ConsoleWin, 'name' | 'type' | 'vmid'>) =>
  w.type === 'kubectl' ? `kubectl · ${w.name ?? w.vmid}` : w.name ?? `${w.type === 'lxc' ? 'CT' : 'VM'} ${w.vmid}`

/**
 * The console page's own label, whole: "name • QEMU 101 • pve1" ("SPICE 101"
 * for SPICE). `hideHost` drops the node, for a vDC tenant: it neither
 * chooses nor reads its hosts.
 */
export const consoleFullTitle = (w: Pick<ConsoleWin, 'name' | 'type' | 'vmid' | 'node' | 'protocol'>, hideHost = false) => {
  if (w.type === 'kubectl') return consoleTitle(w)
  const kind = `${w.protocol === 'spice' ? 'SPICE' : w.type.toUpperCase()} ${w.vmid}`
  const suffix = hideHost ? kind : `${kind} • ${w.node}`

  return w.name ? `${w.name} • ${suffix}` : suffix
}

export const protocolLabel = (w: Pick<ConsoleWin, 'protocol' | 'node'> & { type?: ConsoleWin['type']; namespace?: string }, hideHost = false) => {
  if (w.type === 'kubectl') return `kubectl · ${w.namespace || 'default'}`
  const protocol = w.protocol === 'spice' ? 'SPICE' : 'noVNC'

  return hideHost ? protocol : `${protocol} · ${w.node}`
}

/** The glyph of a window: the guest's, or a terminal for a kubectl console. */
export function ConsoleGlyph({ win, dotBorder }: { win: Pick<ConsoleWin, 'type' | 'status'>; dotBorder: string }) {
  if (win.type === 'kubectl') return <i className='ri-terminal-box-line' aria-hidden style={{ fontSize: '0.9286rem', opacity: 0.8, width: 16, textAlign: 'center' }} />

  return <GuestGlyph type={win.type} status={win.status} dotBorder={dotBorder} />
}

/** Where a window sits in the overview: moved and scaled, never resized (the guest keeps its resolution). */
export interface ConsoleThumb {
  scale: number
  x: number
  y: number
}

interface Props {
  win: ConsoleWin
  /** Stacking rank among the open windows, 0 at the back. */
  rank: number
  front: boolean
  /** Width of the side menu: a maximized window starts right of it. */
  leftInset: number
  /** Height of the task bar: a maximized window stops above it. */
  bottomInset: number
  dispatch: (a: ConsoleWindowsAction) => void
  onDetach: (win: ConsoleWin) => void
  thumb?: ConsoleThumb
  onThumbClick?: (win: ConsoleWin) => void
}

/** The console page of one session: its address is read once, a new session remounts it. */
function ConsoleFrame({ src, title, frameRef, inert }: { src: string; title: string; frameRef: Ref<HTMLIFrameElement>; inert: boolean }) {
  const [address] = useState(src)

  return (
    <Box
      component='iframe'
      ref={frameRef}
      title={title}
      src={address}
      allow='fullscreen; clipboard-read; clipboard-write'
      sx={{ position: 'absolute', inset: 0, width: '100%', height: '100%', border: 0, display: 'block', pointerEvents: inert ? 'none' : 'auto' }}
    />
  )
}

/**
 * A console with no connection, in the overview: the guest's last screenshot
 * (QEMU only, fetched once when the overview opens), else its reconnect hint.
 */
function IdleThumb({ win, hint }: { win: ConsoleWin; hint: string }) {
  const [broken, setBroken] = useState(false)
  const shot = win.type === 'qemu' && !broken
    ? `/api/v1/connections/${encodeURIComponent(win.connId)}/guests/qemu/${encodeURIComponent(win.node)}/${encodeURIComponent(win.vmid)}/screenshot`
    : null

  return (
    <Box sx={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      {shot ? (
        <Box component='img' src={shot} alt='' onError={() => setBroken(true)} sx={{ width: '100%', height: '100%', objectFit: 'contain' }} />
      ) : (
        <Typography variant='body2' sx={{ color: 'grey.400' }}>{hint}</Typography>
      )}
    </Box>
  )
}

/** The public demo has no console to connect to: a guest waiting for a login, and a word saying so. */
function DemoScreen({ win, note }: { win: ConsoleWin; note: string }) {
  return (
    <Box data-testid='console-demo-screen' sx={{ position: 'absolute', inset: 0, p: 1.5, color: 'grey.300', fontFamily: 'monospace', fontSize: 14, whiteSpace: 'pre' }}>
      {demoScreenLines(win).join('\n')}
      <Box component='span' sx={{ display: 'inline-block', width: '0.6em', height: '1.1em', bgcolor: 'grey.300', verticalAlign: 'text-bottom' }} />
      <Typography variant='caption' sx={{ position: 'absolute', right: 12, bottom: 8, color: 'grey.500', fontFamily: 'inherit' }}>{note}</Typography>
    </Box>
  )
}

/** Pointer drag on a handle: the handle captures the pointer, so the console frames under it never steal the move. */
type Pointer = { x: number; y: number }

function useDrag(
  onMove: (dx: number, dy: number, start: { x: number; y: number }, pointer: Pointer) => void,
  onEnd?: (pointer: Pointer) => void
) {
  const start = useRef<{ px: number; py: number; x: number; y: number } | null>(null)

  return (from: { x: number; y: number }) => ({
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return
      e.currentTarget.setPointerCapture?.(e.pointerId)
      start.current = { px: e.clientX, py: e.clientY, ...from }
      e.preventDefault()
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
      const s = start.current

      if (s) onMove(e.clientX - s.px, e.clientY - s.py, s, { x: e.clientX, y: e.clientY })
    },
    onPointerUp: (e: ReactPointerEvent<HTMLElement>) => {
      const dragging = start.current !== null

      start.current = null
      e.currentTarget.releasePointerCapture?.(e.pointerId)
      if (dragging) onEnd?.({ x: e.clientX, y: e.clientY })
    },
  })
}

/**
 * One console of the dashboard in a window of the page (ported from the VDI
 * portal): the noVNC or SPICE console page in a frame, with a title bar to
 * move it and buttons to minimize, maximize, open it in its own window or
 * close it. Minimized, the frame stays mounted and keeps its size: the
 * session lives on and the guest screen is not resized.
 */
export default function ConsoleWindow({ win, rank, front, leftInset, bottomInset, dispatch, onDetach, thumb, onThumbClick }: Props) {
  const t = useTranslations('consoleWindows')
  const hideHost = useIsVdcTenant()
  const theme = useTheme()
  const frame = useRef<HTMLIFrameElement>(null)
  const key = win.key
  const title = consoleTitle(win)
  const mounted = win.link === 'connecting' || win.link === 'live'
  const demo = isDemoConsoles()
  const kubectl = win.type === 'kubectl'
  // A kubectl terminal has nothing to connect: mounted, it is ready.
  const ready = useCallback(() => dispatch({ type: 'linkUp', key }), [dispatch, key])

  const minimized = useRef(win.minimized)
  const active = useRef(front && !win.minimized)

  // Kept for the focus and message handlers below, which outlive this render.
  useEffect(() => {
    minimized.current = win.minimized
    active.current = front && !win.minimized
  }, [win.minimized, front])

  // Tells the console whether it may take the keyboard on its own (when it
  // connects or reconnects): only in the window in front. A console behind
  // another one or minimized must not steal the keystrokes the user is typing
  // elsewhere; a click in it raises its window, which then tells it so.
  // Same origin, to this window's frame only.
  const tellVisibility = useCallback(() => {
    const message: HostToConsole = { source: HOST_SOURCE, type: 'visibility', visible: active.current }

    frame.current?.contentWindow?.postMessage(message, window.location.origin)
  }, [])

  useEffect(tellVisibility, [win.minimized, front, tellVisibility])

  // A click in the console does not reach the page: the page loses the focus
  // to the frame instead. The console also takes the focus on its own
  // (connected, reconnected): that raises a window on screen, never restores
  // a minimized one. A minimized window's frame never keeps the focus:
  // keystrokes must not reach a guest the user cannot see. The focus goes
  // back where it was, else to the window's entry in the task bar.
  useEffect(() => {
    let previous: HTMLElement | null = null
    const onFocusIn = (e: FocusEvent) => {
      if (e.target instanceof HTMLElement && e.target.tagName !== 'IFRAME') previous = e.target
    }
    const check = () => setTimeout(() => {
      const f = frame.current

      if (!f || document.activeElement !== f) return

      if (!minimized.current) {
        dispatch({ type: 'raise', key })

        return
      }

      const entry = [...document.querySelectorAll<HTMLElement>('[data-console-entry]')].find(el => el.dataset.consoleEntry === key)
      const back = previous && previous.isConnected && previous !== document.body && !previous.closest('[data-minimized="true"]') ? previous : entry

      f.blur()
      back?.focus({ preventScroll: true })
      if (document.activeElement !== back) entry?.focus({ preventScroll: true })
    }, 0)
    const f = frame.current

    document.addEventListener('focusin', onFocusIn)
    window.addEventListener('blur', check)
    f?.addEventListener('focus', check)

    return () => {
      document.removeEventListener('focusin', onFocusIn)
      window.removeEventListener('blur', check)
      f?.removeEventListener('focus', check)
    }
    // A new session or a reconnection remounts the frame: listen to the new one.
  }, [dispatch, key, win.session, mounted])

  // The console's own messages: same origin, and only from this window's frame.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== window.location.origin || !frame.current || e.source !== frame.current.contentWindow) return
      const data = e.data

      if (data?.source !== CONSOLE_SOURCE) return
      if (data.type === 'ready') tellVisibility()
      if (data.type === 'connected' || data.type === 'failed') dispatch({ type: 'linkUp', key })
      if (data.type === 'close') dispatch({ type: 'close', key })

      if (data.type === 'status') {
        dispatch({
          type: 'status',
          key,
          ...(typeof data.name === 'string' && data.name ? { name: data.name } : {}),
          ...(typeof data.status === 'string' && data.status ? { status: data.status } : {}),
        })
      }
    }

    window.addEventListener('message', onMessage)

    return () => window.removeEventListener('message', onMessage)
  }, [dispatch, key, tellVisibility])

  // A simulated console has nothing to wait for: its node's slot goes at once.
  useEffect(() => {
    if (demo && win.link === 'connecting') dispatch({ type: 'linkUp', key })
  }, [demo, win.link, dispatch, key])

  const minimize = useCallback(() => dispatch({ type: 'minimize', key, now: Date.now() }), [dispatch, key])
  // Dragged by its title bar: against an edge, in a corner or on a layout at
  // the top, it shows where it would land and goes there when dropped.
  const [snap, setSnap] = useState<SnapHit | null>(null)
  const workArea = (): Rect => ({ x: leftInset, y: 0, w: window.innerWidth - leftInset, h: window.innerHeight - bottomInset })
  const move = useDrag(
    (dx, dy, s, p) => {
      dispatch({ type: 'move', key, x: s.x + dx, y: s.y + dy })
      const hit = snapTarget(p, workArea())

      setSnap(prev => (JSON.stringify(prev) === JSON.stringify(hit) ? prev : hit))
    },
    p => {
      const hit = snapTarget(p, workArea())

      setSnap(null)
      if (hit?.target) dispatch({ type: 'place', key, rect: hit.target, maximize: hit.maximize })
    }
  )
  const resize = useDrag((dx, dy, s) => dispatch({ type: 'resize', key, w: s.x + dx, h: s.y + dy }))

  const button = (label: string, icon: string, onClick: () => void) => (
    <Tooltip title={label}>
      <IconButton size='small' aria-label={label} onClick={onClick} sx={{ p: 0.5 }}>
        <i className={icon} style={{ fontSize: 16 }} aria-hidden />
      </IconButton>
    </Tooltip>
  )

  const place = win.maximized
    ? { top: 0, left: leftInset, width: `calc(100% - ${leftInset}px)`, height: `calc(100% - ${bottomInset}px)` }
    : { top: win.y, left: win.x, width: win.w, height: win.h }
  const shown = !win.minimized || !!thumb

  return (
    <>
    {snap?.target && <SnapPreview target={snap.target} rank={rank} />}
    {snap?.flyout && <SnapLayouts hit={snap} area={workArea()} />}
    <Paper
      elevation={front || thumb ? 12 : 4}
      data-testid={`console-window-${key}`}
      data-minimized={String(win.minimized)}
      role='dialog'
      aria-label={title}
      onPointerDownCapture={() => { if (!front && !thumb) dispatch({ type: 'raise', key }) }}
      onClick={thumb ? () => onThumbClick?.(win) : undefined}
      sx={{
        position: 'absolute',
        ...place,
        zIndex: rank,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        border: '1px solid',
        borderColor: front ? 'primary.main' : 'divider',
        borderRadius: win.maximized && !thumb ? 0 : 1,
        visibility: shown ? 'visible' : 'hidden',
        pointerEvents: shown ? 'auto' : 'none',
        cursor: thumb ? 'pointer' : undefined,
        transformOrigin: '0 0',
        transform: thumb ? `translate(${thumb.x - (typeof place.left === 'number' ? place.left : 0)}px, ${thumb.y - (typeof place.top === 'number' ? place.top : 0)}px) scale(${thumb.scale})` : 'none',
        transition: 'transform 150ms ease',
        '@media (prefers-reduced-motion: reduce)': { transition: 'none' },
      }}
    >
      <Box
        {...(win.maximized || thumb ? {} : move({ x: win.x, y: win.y }))}
        onDoubleClick={thumb ? undefined : () => dispatch({ type: 'toggleMaximize', key })}
        sx={{
          height: TITLE_HEIGHT, flexShrink: 0, display: 'flex', alignItems: 'center', gap: 1, pl: 1.5, pr: 0.5,
          bgcolor: 'background.paper', borderBottom: '1px solid', borderColor: 'divider',
          cursor: win.maximized || thumb ? 'inherit' : 'move', userSelect: 'none', touchAction: 'none',
        }}
      >
        <ConsoleGlyph win={win} dotBorder={theme.palette.background.paper} />
        <Typography variant='body2' noWrap sx={{ fontWeight: 600, minWidth: 0 }}>{consoleFullTitle(win, hideHost)}</Typography>
        {!thumb && (
          <Box sx={{ ml: 'auto', display: 'flex', alignItems: 'center' }}>
            {button(t('minimize'), 'ri-subtract-line', minimize)}
            {button(win.maximized ? t('restore') : t('maximize'), win.maximized ? 'ri-collapse-diagonal-line' : 'ri-expand-diagonal-line', () => dispatch({ type: 'toggleMaximize', key }))}
            {!demo && !kubectl && button(t('openInTab'), 'ri-external-link-line', () => onDetach(win))}
            {button(t('close'), 'ri-close-line', () => dispatch({ type: 'close', key }))}
          </Box>
        )}
      </Box>
      <Box sx={{ position: 'relative', flex: 1, bgcolor: '#000' }}>
        {kubectl && mounted ? (
          <KubectlTerminal clusterId={win.connId} clusterName={win.name ?? win.vmid} namespace={win.namespace} active={front && !win.minimized && !thumb} onReady={ready} />
        ) : demo && (mounted || thumb) ? (
          <DemoScreen win={win} note={t('demoScreen')} />
        ) : mounted ? (
          <ConsoleFrame key={win.session} frameRef={frame} title={title} src={consoleUrl(win, true, hideHost)} inert={!!thumb} />
        ) : thumb ? (
          <IdleThumb win={win} hint={t('reconnect')} />
        ) : (
          <Box sx={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Button
              color='inherit'
              startIcon={<i className='ri-refresh-line' aria-hidden />}
              onClick={() => dispatch({ type: 'focus', key })}
              sx={{ color: 'grey.400', textTransform: 'none' }}
            >
              {t('reconnect')}
            </Button>
          </Box>
        )}
      </Box>
      {!win.maximized && !thumb && (
        <Box
          {...resize({ x: win.w, y: win.h })}
          aria-hidden
          sx={{ position: 'absolute', right: 0, bottom: 0, width: 16, height: 16, cursor: 'nwse-resize', touchAction: 'none', zIndex: 1 }}
        />
      )}
    </Paper>
    </>
  )
}

/**
 * The consoles of the dashboard in windows of the page (ported from the VDI
 * portal's desktopWindows): one window per guest, listed in the task bar
 * where it is raised, minimized or closed. Pure state, shared by the
 * provider and the tests.
 *
 * A window's frame (the noVNC or SPICE console page) asks for its own ticket
 * when it loads. `link` says whether that frame is mounted:
 * - idle: no frame (restored minimized after a reload, or parked after
 *   PARK_AFTER_MS minimized); a click mounts it again;
 * - queued: waiting for its node, one ticket request at a time per node
 *   (pvedaemon has three workers, a reload must not fire them all at once);
 * - connecting: mounted, holding its node's slot until the console says it
 *   connected or failed, or CONNECT_SLOT_TIMEOUT_MS goes by;
 * - live: mounted, slot released.
 *
 * A kubectl console (type "kubectl", internal/kubeconsole in the
 * orchestrator) is a window of the same kind: connId and vmid hold the
 * cluster id, node is "kubectl", its terminal says it is ready at once and
 * is never parked (it holds no connection, only its output).
 */

export type GuestType = 'qemu' | 'lxc'
/** What a window shows: a guest's console, or a cluster's kubectl console. */
export type ConsoleKind = GuestType | 'kubectl'
export type ConsoleProtocol = 'novnc' | 'spice'
export type ConsoleLink = 'idle' | 'queued' | 'connecting' | 'live'

export interface ConsoleTarget {
  connId: string
  type: ConsoleKind
  node: string
  vmid: string
  protocol?: ConsoleProtocol
  name?: string
  /** kubectl: the namespace a command uses when it names none. */
  namespace?: string
}

export interface ConsoleWin {
  key: string
  connId: string
  type: ConsoleKind
  node: string
  vmid: string
  protocol: ConsoleProtocol
  name?: string
  /** kubectl: the namespace a command uses when it names none. */
  namespace?: string
  /** The guest's power state, as its console page last read it. */
  status?: string
  x: number
  y: number
  w: number
  h: number
  /** Stacking order: the highest is in front. */
  z: number
  minimized: boolean
  maximized: boolean
  minimizedAt: number | null
  link: ConsoleLink
  /** Changes when the frame must be mounted again (other protocol or node). */
  session: number
}

export interface ConsoleWindowsState {
  windows: ConsoleWin[]
  /** Last z and session number handed out. */
  top: number
  overview: boolean
}

/** What a reload keeps: never a ticket, a password or a socket address. */
export type PersistedWin = Pick<
  ConsoleWin,
  'connId' | 'type' | 'node' | 'vmid' | 'protocol' | 'name' | 'namespace' | 'x' | 'y' | 'w' | 'h' | 'z' | 'minimized' | 'maximized'
>

export type ConsoleWindowsAction =
  | { type: 'open'; target: ConsoleTarget; viewport: { w: number; h: number } }
  /**
   * focus: the user asked for the window: raised, restored if minimized.
   * raise: its console took the focus: raised only if it is on screen.
   */
  | { type: 'close' | 'focus' | 'raise' | 'toggleMaximize' | 'linkUp'; key: string }
  | { type: 'minimize' | 'toggle'; key: string; now: number }
  | { type: 'move'; key: string; x: number; y: number }
  | { type: 'resize'; key: string; w: number; h: number }
  /** Dropped on a snap zone (src/lib/console/snapLayouts.ts): that zone, or maximized. */
  | { type: 'place'; key: string; rect: { x: number; y: number; w: number; h: number }; maximize?: boolean }
  | { type: 'status'; key: string; name?: string; status?: string }
  | { type: 'park'; now: number }
  | { type: 'restore'; windows: PersistedWin[] }
  | { type: 'overview'; open: boolean }
  | { type: 'closeAll' }

export const PARK_AFTER_MS = 15 * 60_000
export const CONNECT_SLOT_TIMEOUT_MS = 20_000
export const MIN_WINDOW = { w: 480, h: 320 }
const CASCADE = 28
/** Room left at the left of a window dragged away: its title bar stays reachable. */
const KEEP_VISIBLE = 120

export const POPUP_FEATURES = 'width=1024,height=768,menubar=no,toolbar=no,location=no,status=no'

export const initialConsoleWindows: ConsoleWindowsState = { windows: [], top: 0, overview: false }

export function consoleKey(t: Pick<ConsoleTarget, 'connId' | 'type' | 'vmid'>): string {
  return `${t.connId}:${t.type}:${t.vmid}`
}

const nodeOf = (w: Pick<ConsoleWin, 'connId' | 'node'>) => `${w.connId}:${w.node}`

/** The window in front: the highest one that is not minimized. */
export function frontWindow(s: ConsoleWindowsState): ConsoleWin | null {
  return s.windows.filter(w => !w.minimized).reduce<ConsoleWin | null>((a, w) => (!a || w.z > a.z ? w : a), null)
}

/** Stacking rank of each window, 0 at the back. */
export function ranks(s: ConsoleWindowsState): Map<string, number> {
  return new Map([...s.windows].sort((a, b) => a.z - b.z).map((w, i) => [w.key, i]))
}

/**
 * The console page of a guest. `hideHost` is for a vDC tenant, which neither
 * chooses nor reads its hosts: the page then labels itself without the node.
 */
export function consoleUrl(t: ConsoleTarget, embedded: boolean, hideHost = false): string {
  const page = t.protocol === 'spice' ? 'spice' : 'novnc'
  const query = `connId=${encodeURIComponent(t.connId)}&type=${encodeURIComponent(t.type)}&node=${encodeURIComponent(t.node)}&vmid=${encodeURIComponent(t.vmid)}`

  return `/${page}/console.html?${query}${embedded ? '&embedded=1' : ''}${hideHost ? '&nohost=1' : ''}`
}

/** The node of every kubectl window: it never waits for a guest's node. */
export const KUBECTL_NODE = 'kubectl'

/** The kubectl console of a cluster, as a window target. */
export function kubectlTarget(clusterId: string, name: string, namespace?: string): ConsoleTarget {
  return { connId: clusterId, type: 'kubectl', node: KUBECTL_NODE, vmid: clusterId, name, ...(namespace ? { namespace } : {}) }
}

/** The console in a browser window of its own, as before the task bar. A kubectl console has no page of its own. */
export function openConsolePopup(t: ConsoleTarget, hideHost = false): void {
  if (t.type === 'kubectl') return
  const name = t.protocol === 'spice' ? `console-spice-${t.vmid}` : `console-${t.vmid}`

  window.open(consoleUrl(t, false, hideHost), name, POPUP_FEATURES)
}

/** A window without a frame gets back in line for one. */
const wake = (w: ConsoleWin): Partial<ConsoleWin> => (w.link === 'idle' ? { link: 'queued' } : {})

function update(s: ConsoleWindowsState, key: string, change: (w: ConsoleWin, top: number) => Partial<ConsoleWin>, raise = false): ConsoleWindowsState {
  const top = raise ? s.top + 1 : s.top

  return { ...s, top, windows: s.windows.map(w => (w.key === key ? { ...w, ...change(w, top), ...(raise ? { z: top } : {}) } : w)) }
}

/** Each node with no window connecting lets its highest queued one connect. */
function settle(s: ConsoleWindowsState): ConsoleWindowsState {
  const busy = new Set(s.windows.filter(w => w.link === 'connecting').map(nodeOf))
  const next = new Map<string, ConsoleWin>()

  for (const w of s.windows) {
    if (w.link !== 'queued' || busy.has(nodeOf(w))) continue
    const best = next.get(nodeOf(w))

    if (!best || w.z > best.z) next.set(nodeOf(w), w)
  }

  if (next.size === 0) return s
  const promoted = new Set([...next.values()].map(w => w.key))

  return { ...s, windows: s.windows.map(w => (promoted.has(w.key) ? { ...w, link: 'connecting' } : w)) }
}

function reduce(s: ConsoleWindowsState, a: ConsoleWindowsAction): ConsoleWindowsState {
  switch (a.type) {
    case 'open': {
      const key = consoleKey(a.target)
      const found = s.windows.find(w => w.key === key)

      if (found) {
        return update(s, key, (w, top) => {
          const protocol = a.target.protocol ?? w.protocol
          // Another protocol, or the guest moved to another node: a new frame.
          const remount = protocol !== w.protocol || a.target.node !== w.node

          return {
            minimized: false,
            minimizedAt: null,
            ...(a.target.name ? { name: a.target.name } : {}),
            ...(remount ? { protocol, node: a.target.node, session: top, link: 'queued' } : wake(w)),
          }
        }, true)
      }

      const top = s.top + 1
      const n = s.windows.length
      const w = Math.max(MIN_WINDOW.w, Math.min(1024, a.viewport.w - 120))
      const h = Math.max(MIN_WINDOW.h, Math.min(680, a.viewport.h - 160))
      const x = Math.max(0, Math.min(a.viewport.w - w, Math.round((a.viewport.w - w) / 2) + (n % 10) * CASCADE))
      const y = Math.max(0, Math.min(a.viewport.h - h, 72 + (n % 10) * CASCADE))
      const { connId, type, node, vmid, name, namespace } = a.target

      return {
        ...s,
        top,
        windows: [...s.windows, {
          key, connId, type, node, vmid, protocol: a.target.protocol ?? 'novnc', ...(name ? { name } : {}), ...(namespace ? { namespace } : {}),
          x, y, w, h, z: top, minimized: false, maximized: false, minimizedAt: null, link: 'queued', session: top,
        }],
      }
    }
    case 'close': {
      const windows = s.windows.filter(w => w.key !== a.key)

      return { ...s, windows, overview: s.overview && windows.length > 0 }
    }
    case 'focus':
      return update(s, a.key, w => ({ minimized: false, minimizedAt: null, ...wake(w) }), frontWindow(s)?.key !== a.key)
    case 'raise': {
      const w = s.windows.find(x => x.key === a.key)

      return !w || w.minimized || frontWindow(s)?.key === a.key ? s : update(s, a.key, () => ({}), true)
    }
    case 'minimize':
      return update(s, a.key, () => ({ minimized: true, minimizedAt: a.now }))
    case 'toggleMaximize':
      return update(s, a.key, w => ({ maximized: !w.maximized, minimized: false, minimizedAt: null }), true)
    case 'toggle': {
      // The task bar: restore a minimized window, minimize the one in front, raise the others.
      const w = s.windows.find(x => x.key === a.key)

      if (!w) return s
      if (w.minimized) return update(s, a.key, x => ({ minimized: false, minimizedAt: null, ...wake(x) }), true)
      if (frontWindow(s)?.key === a.key) return update(s, a.key, () => ({ minimized: true, minimizedAt: a.now }))

      return update(s, a.key, x => wake(x), true)
    }
    case 'move':
      return update(s, a.key, w => ({ x: Math.max(KEEP_VISIBLE - w.w, a.x), y: Math.max(0, a.y) }))
    case 'resize':
      return update(s, a.key, () => ({ w: Math.max(MIN_WINDOW.w, a.w), h: Math.max(MIN_WINDOW.h, a.h) }))
    case 'place':
      return update(s, a.key, () => (a.maximize
        ? { maximized: true }
        : { x: a.rect.x, y: a.rect.y, w: Math.max(MIN_WINDOW.w, a.rect.w), h: Math.max(MIN_WINDOW.h, a.rect.h), maximized: false }))
    case 'linkUp':
      return update(s, a.key, w => (w.link === 'connecting' ? { link: 'live' } : {}))
    case 'status':
      return update(s, a.key, () => ({
        ...(a.name ? { name: a.name } : {}),
        ...(a.status ? { status: a.status } : {}),
      }))
    case 'park': {
      // A kubectl console holds no connection: parking it would only lose its output.
      const due = (w: ConsoleWin) => w.type !== 'kubectl' && w.minimized && w.minimizedAt !== null && a.now - w.minimizedAt >= PARK_AFTER_MS && w.link !== 'idle'

      // Checked every 30 s: nothing due changes nothing (no render, no save).
      return s.windows.some(due) ? { ...s, windows: s.windows.map(w => (due(w) ? { ...w, link: 'idle' } : w)) } : s
    }
    case 'restore': {
      const windows = a.windows.map((p, i): ConsoleWin => ({
        ...p,
        key: consoleKey(p),
        minimizedAt: null,
        link: p.minimized ? 'idle' : 'queued',
        session: i + 1,
      }))
      const top = windows.reduce((m, w) => Math.max(m, w.z, w.session), 0)

      return { windows, top, overview: false }
    }
    case 'overview':
      return s.overview === a.open ? s : { ...s, overview: a.open }
    case 'closeAll':
      return { ...s, windows: [], overview: false }
  }
}

export function consoleWindows(s: ConsoleWindowsState, a: ConsoleWindowsAction): ConsoleWindowsState {
  const next = reduce(s, a)

  return next === s ? s : settle(next)
}

/** The guest type of a row or a tree node, as the console routes name it. */
export function guestType(type: string): GuestType {
  return type === 'lxc' ? 'lxc' : 'qemu'
}

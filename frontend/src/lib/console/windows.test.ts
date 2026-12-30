import { describe, expect, it, vi } from 'vitest'

import {
  PARK_AFTER_MS,
  consoleKey,
  consoleUrl,
  openConsolePopup,
  consoleWindows,
  frontWindow,
  guestType,
  initialConsoleWindows,
  kubectlTarget,
  ranks,
  type ConsoleTarget,
  type ConsoleWindowsAction,
  type ConsoleWindowsState,
} from './windows'

const viewport = { w: 1600, h: 900 }
const vm = (vmid: string, node = 'pve1', extra: Partial<ConsoleTarget> = {}): ConsoleTarget => ({ connId: 'c', type: 'qemu', node, vmid, ...extra })
const run = (...actions: ConsoleWindowsAction[]): ConsoleWindowsState => actions.reduce(consoleWindows, initialConsoleWindows)
const open = (t: ConsoleTarget): ConsoleWindowsAction => ({ type: 'open', target: t, viewport })
const win = (s: ConsoleWindowsState, t: ConsoleTarget) => s.windows.find(w => w.key === consoleKey(t))!

describe('console windows', () => {
  it('open twice raises the existing window instead of adding one', () => {
    const a = vm('101')
    const s = run(open(a), open(vm('102', 'pve2')), open(a))

    expect(s.windows).toHaveLength(2)
    expect(frontWindow(s)?.key).toBe(consoleKey(a))
  })

  it('open of a minimized idle window restores and queues it', () => {
    const a = vm('101')
    let s = run(open(a), { type: 'linkUp', key: consoleKey(a) }, { type: 'minimize', key: consoleKey(a), now: 0 }, { type: 'park', now: PARK_AFTER_MS })
    expect(win(s, a).link).toBe('idle')

    s = consoleWindows(s, open(a))
    expect(win(s, a).minimized).toBe(false)
    // Alone on its node: queued then promoted at once.
    expect(win(s, a).link).toBe('connecting')
  })

  it('switching protocol keeps one window and remounts it', () => {
    const a = vm('101')
    const s1 = run(open(a))
    const s2 = consoleWindows(s1, open({ ...a, protocol: 'spice' }))

    expect(s2.windows).toHaveLength(1)
    expect(win(s2, a).protocol).toBe('spice')
    expect(win(s2, a).session).not.toBe(win(s1, a).session)
  })

  it('only one window connects per node', () => {
    const a = vm('101'), b = vm('102'), c = vm('103')
    let s = run(open(a), open(b), open(c))
    const links = () => s.windows.map(w => w.link)

    expect(links().filter(l => l === 'connecting')).toHaveLength(1)
    expect(links().filter(l => l === 'queued')).toHaveLength(2)

    const first = s.windows.find(w => w.link === 'connecting')!
    s = consoleWindows(s, { type: 'linkUp', key: first.key })
    expect(first.key).toBe(consoleKey(a))
    // The next one is the highest in the stack: the last opened.
    expect(win(s, c).link).toBe('connecting')
    expect(win(s, b).link).toBe('queued')
  })

  it('windows on different nodes connect in parallel', () => {
    const s = run(open(vm('101', 'pve1')), open(vm('201', 'pve2')))

    expect(s.windows.every(w => w.link === 'connecting')).toBe(true)
  })

  it('toggle minimizes the front window and records minimizedAt', () => {
    const a = vm('101')
    let s = run(open(a), { type: 'toggle', key: consoleKey(a), now: 1234 })
    expect(win(s, a).minimized).toBe(true)
    expect(win(s, a).minimizedAt).toBe(1234)

    s = consoleWindows(s, { type: 'toggle', key: consoleKey(a), now: 2000 })
    expect(win(s, a).minimized).toBe(false)
    expect(win(s, a).minimizedAt).toBeNull()
  })

  it('park idles only windows minimized for 15 minutes', () => {
    const a = vm('101')
    const s = run(open(a), { type: 'linkUp', key: consoleKey(a) }, { type: 'minimize', key: consoleKey(a), now: 1000 })

    expect(win(consoleWindows(s, { type: 'park', now: 1000 + 899_999 }), a).link).toBe('live')
    expect(win(consoleWindows(s, { type: 'park', now: 1000 + 900_000 }), a).link).toBe('idle')
  })

  it('restore queues visible windows and idles minimized ones', () => {
    const base = { x: 0, y: 0, w: 800, h: 600, maximized: false }
    const s = run({
      type: 'restore',
      windows: [
        { ...vm('101'), protocol: 'novnc', z: 3, minimized: false, ...base },
        { ...vm('102'), protocol: 'novnc', z: 1, minimized: true, ...base },
        { ...vm('103'), protocol: 'novnc', z: 2, minimized: false, ...base },
      ],
    })

    expect(win(s, vm('101')).link).toBe('connecting')
    expect(win(s, vm('103')).link).toBe('queued')
    expect(win(s, vm('102')).link).toBe('idle')
    expect(s.top).toBe(3)
  })

  it('ranks orders by z with no upper bound', () => {
    const s = run(...Array.from({ length: 120 }, (_, i) => open(vm(String(1000 + i), `n${i}`))))
    const r = ranks(s)

    expect([...r.values()].sort((x, y) => x - y)).toEqual(Array.from({ length: 120 }, (_, i) => i))
    expect(r.get(consoleKey(vm('1119', 'n119')))).toBe(119)
  })

  it('consoleUrl builds the embedded noVNC and SPICE addresses', () => {
    expect(consoleUrl({ connId: 'c 1', type: 'qemu', node: 'pve1', vmid: '101' }, true))
      .toBe('/novnc/console.html?connId=c%201&type=qemu&node=pve1&vmid=101&embedded=1')
    expect(consoleUrl({ connId: 'c', type: 'qemu', node: 'pve1', vmid: '101', protocol: 'spice' }, false))
      .toBe('/spice/console.html?connId=c&type=qemu&node=pve1&vmid=101')
  })

  it('consoleUrl tells the page of a vDC tenant to label itself without the host', () => {
    expect(consoleUrl({ connId: 'c', type: 'qemu', node: 'pve1', vmid: '101' }, true, true))
      .toBe('/novnc/console.html?connId=c&type=qemu&node=pve1&vmid=101&embedded=1&nohost=1')
    expect(consoleUrl({ connId: 'c', type: 'qemu', node: 'pve1', vmid: '101', protocol: 'spice' }, false, true))
      .toBe('/spice/console.html?connId=c&type=qemu&node=pve1&vmid=101&nohost=1')
  })

  it('openConsolePopup opens that page in a window of its own, with or without the host label', () => {
    const openSpy = vi.fn()
    vi.stubGlobal('window', { open: openSpy })

    openConsolePopup({ connId: 'c', type: 'qemu', node: 'pve1', vmid: '101' })
    openConsolePopup({ connId: 'c', type: 'qemu', node: 'pve1', vmid: '101', protocol: 'spice' }, true)

    expect(openSpy.mock.calls.map(c => [c[0], c[1]])).toEqual([
      ['/novnc/console.html?connId=c&type=qemu&node=pve1&vmid=101', 'console-101'],
      ['/spice/console.html?connId=c&type=qemu&node=pve1&vmid=101&nohost=1', 'console-spice-101'],
    ])
    vi.unstubAllGlobals()
  })

  it('close removes the window and frees its node for the next one', () => {
    const a = vm('101'), b = vm('102')
    const s = run(open(a), open(b), { type: 'close', key: consoleKey(a) })

    expect(s.windows.map(w => w.key)).toEqual([consoleKey(b)])
    expect(win(s, b).link).toBe('connecting')
  })

  it('guestType reads a container as lxc and anything else as qemu', () => {
    expect(guestType('lxc')).toBe('lxc')
    expect(guestType('qemu')).toBe('qemu')
    expect(guestType('')).toBe('qemu')
  })

  it('reopening a console after its guest moved remounts it on the new node', () => {
    const a = vm('101')
    const s1 = run(open(a), { type: 'linkUp', key: consoleKey(a) })
    const s2 = consoleWindows(s1, open({ ...a, node: 'pve2' }))

    expect(s2.windows).toHaveLength(1)
    expect(win(s2, a).node).toBe('pve2')
    expect(win(s2, a).session).not.toBe(win(s1, a).session)
    expect(win(s2, a).link).toBe('connecting')
  })

  it('closing the last window closes the overview', () => {
    const a = vm('101')
    const s = run(open(a), { type: 'overview', open: true }, { type: 'close', key: consoleKey(a) })

    expect(s.overview).toBe(false)
  })

  it('park returns the same state when no window is due', () => {
    const a = vm('101')
    const s = run(open(a), { type: 'linkUp', key: consoleKey(a) }, { type: 'minimize', key: consoleKey(a), now: 1000 })

    expect(consoleWindows(s, { type: 'park', now: 2000 })).toBe(s)
  })

  it('closeAll closes every window and the overview', () => {
    const s = run(open(vm('101')), open(vm('202', 'pve2')), { type: 'overview', open: true }, { type: 'closeAll' })

    expect(s.windows).toEqual([])
    expect(s.overview).toBe(false)
  })

  it('place puts a window in a snap zone, out of maximized', () => {
    const a = vm('101')
    const s = run(open(a), { type: 'toggleMaximize', key: consoleKey(a) }, { type: 'place', key: consoleKey(a), rect: { x: 68, y: 0, w: 926, h: 1041 } })

    expect(win(s, a)).toMatchObject({ x: 68, y: 0, w: 926, h: 1041, maximized: false })
  })

  it('place with maximize maximizes the window', () => {
    const a = vm('101')
    const s = run(open(a), { type: 'place', key: consoleKey(a), rect: { x: 0, y: 0, w: 10, h: 10 }, maximize: true })

    expect(win(s, a).maximized).toBe(true)
    expect(win(s, a).w).toBeGreaterThan(10)
  })
})

describe('kubectl console windows', () => {
  it('opens a cluster console as a window of its own, never parked, and never as a popup', () => {
    const k = kubectlTarget('cl-1', 'prod', 'shop')
    expect(k).toEqual({ connId: 'cl-1', type: 'kubectl', node: 'kubectl', vmid: 'cl-1', name: 'prod', namespace: 'shop' })
    let s = run(open(k), open(vm('101')))
    expect(win(s, k)).toMatchObject({ type: 'kubectl', name: 'prod', namespace: 'shop', link: 'connecting' })
    s = consoleWindows(s, { type: 'linkUp', key: consoleKey(k) })
    s = consoleWindows(s, { type: 'minimize', key: consoleKey(k), now: 0 })
    s = consoleWindows(s, { type: 'park', now: PARK_AFTER_MS })
    expect(win(s, k).link).toBe('live')

    const popup = vi.fn()
    vi.stubGlobal('window', { open: popup })
    openConsolePopup(k)
    expect(popup).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })
})


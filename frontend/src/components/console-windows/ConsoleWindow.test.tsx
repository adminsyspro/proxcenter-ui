/**
 * A console window of the dashboard: its console page in a frame, the
 * messages it accepts from that frame only, and the visibility it tells it.
 */
import { useReducer } from 'react'

import { act, cleanup, fireEvent } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { renderWithProviders, screen, userEvent } from '@/__tests__/setup/renderWithProviders'
import { HOST_SOURCE } from '@/lib/console/embed'
import { consoleKey, consoleWindows, frontWindow, initialConsoleWindows, ranks, type ConsoleTarget, type ConsoleWindowsAction, type ConsoleWindowsState } from '@/lib/console/windows'

import ConsoleWindow, { consoleFullTitle, protocolLabel } from './ConsoleWindow'

const { vdcTenant } = vi.hoisted(() => ({ vdcTenant: { value: false } }))
vi.mock('@/hooks/useIsVdcTenant', () => ({ useIsVdcTenant: () => vdcTenant.value }))

const VIEW = { w: 1600, h: 900 }
const web: ConsoleTarget = { connId: 'c', type: 'qemu', node: 'pve1', vmid: '101' }
const KEY = consoleKey(web)
const opened = (...actions: ConsoleWindowsAction[]) => [{ type: 'open', target: web, viewport: VIEW } as ConsoleWindowsAction, ...actions].reduce(consoleWindows, initialConsoleWindows)

function Windows({ start, leftInset = 0 }: { start: ConsoleWindowsState; leftInset?: number }) {
  const [s, dispatch] = useReducer(consoleWindows, start)
  const r = ranks(s)
  const front = frontWindow(s)?.key

  return (
    <>
      {s.windows.map(w => (
        <ConsoleWindow key={w.key} win={w} rank={r.get(w.key) ?? 0} front={w.key === front} leftInset={leftInset} bottomInset={36} dispatch={dispatch} onDetach={vi.fn()} />
      ))}
      <output data-testid='count'>{s.windows.length}</output>
    </>
  )
}

const frame = () => screen.getByTestId(`console-window-${KEY}`).querySelector('iframe') as HTMLIFrameElement
const fromFrame = (source: unknown, data: unknown) =>
  act(() => { window.dispatchEvent(new MessageEvent('message', { origin: window.location.origin, source: source as Window, data })) })

afterEach(() => {
  cleanup()
  vdcTenant.value = false
})

describe('ConsoleWindow', () => {
  it('frames the embedded console page of its guest', () => {
    renderWithProviders(<Windows start={opened()} />)

    expect(frame().getAttribute('src')).toBe('/novnc/console.html?connId=c&type=qemu&node=pve1&vmid=101&embedded=1')
  })

  it('posts visibility false to its frame when minimized', async () => {
    renderWithProviders(<Windows start={opened()} />)
    const post = vi.spyOn(frame().contentWindow!, 'postMessage')

    await userEvent.click(screen.getByRole('button', { name: 'Minimize' }))
    expect(post).toHaveBeenLastCalledWith({ source: HOST_SOURCE, type: 'visibility', visible: false }, window.location.origin)
  })

  it('tells a window behind another one that it may not take the keyboard', () => {
    const other: ConsoleTarget = { connId: 'c', type: 'qemu', node: 'pve2', vmid: '202' }
    renderWithProviders(<Windows start={opened({ type: 'open', target: other, viewport: VIEW })} />)
    const post = vi.spyOn(frame().contentWindow!, 'postMessage')

    fireEvent.pointerDown(screen.getByTestId(`console-window-${KEY}`))
    expect(post).toHaveBeenLastCalledWith({ source: HOST_SOURCE, type: 'visibility', visible: true }, window.location.origin)

    fireEvent.pointerDown(screen.getByTestId(`console-window-${consoleKey(other)}`))
    expect(post).toHaveBeenLastCalledWith({ source: HOST_SOURCE, type: 'visibility', visible: false }, window.location.origin)
  })

  it('ignores messages from another frame', () => {
    renderWithProviders(<Windows start={opened()} />)

    fromFrame(window, { source: 'proxcenter-console', type: 'close' })
    expect(screen.getByTestId('count')).toHaveTextContent('1')
  })

  it('closes on a close message from its own frame', () => {
    renderWithProviders(<Windows start={opened()} />)

    fromFrame(frame().contentWindow, { source: 'proxcenter-console', type: 'close' })
    expect(screen.getByTestId('count')).toHaveTextContent('0')
  })

  it('titles itself with the name its console read', () => {
    renderWithProviders(<Windows start={opened()} />)
    expect(screen.getByTestId(`console-window-${KEY}`)).toHaveAccessibleName('VM 101')

    fromFrame(frame().contentWindow, { source: 'proxcenter-console', type: 'status', name: 'web-01', status: 'running' })
    expect(screen.getByTestId(`console-window-${KEY}`)).toHaveAccessibleName('web-01')
  })

  it('shows the whole console title once, in its title bar', () => {
    renderWithProviders(<Windows start={opened()} />)
    const bar = screen.getByTestId(`console-window-${KEY}`)
    expect(bar).toHaveTextContent('QEMU 101 • pve1')

    fromFrame(frame().contentWindow, { source: 'proxcenter-console', type: 'status', name: 'ha-airgap-231', status: 'running' })
    expect(screen.getByText('ha-airgap-231 • QEMU 101 • pve1')).toBeInTheDocument()
    expect(bar).not.toHaveTextContent('noVNC')
  })

  it('a maximized window starts right of the side menu', () => {
    renderWithProviders(<Windows start={opened({ type: 'toggleMaximize', key: KEY })} leftInset={68} />)

    expect(screen.getByTestId(`console-window-${KEY}`)).toHaveStyle({ left: '68px', width: 'calc(100% - 68px)' })
  })

  it('renders no frame while idle, and a click reconnects it', async () => {
    const start = consoleWindows(initialConsoleWindows, {
      type: 'restore',
      windows: [{ ...web, protocol: 'novnc', x: 0, y: 0, w: 800, h: 600, z: 1, minimized: false, maximized: false }],
    })
    // Visible but idle: what a reload leaves of a window parked in the bar, once restored.
    const idle = { ...start, windows: start.windows.map(w => ({ ...w, link: 'idle' as const })) }
    renderWithProviders(<Windows start={idle} />)

    expect(frame()).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Disconnected, click to reconnect' }))
    expect(frame()).not.toBeNull()
  })

  it('dragged against the left edge, a window shows where it lands and takes the left half', () => {
    vi.stubGlobal('innerWidth', 1600)
    vi.stubGlobal('innerHeight', 900)
    renderWithProviders(<Windows start={opened()} leftInset={68} />)
    const bar = screen.getByText('QEMU 101 • pve1').parentElement as HTMLElement
    const w = window.innerWidth - 68
    const h = window.innerHeight - 36

    fireEvent.pointerDown(bar, { button: 0, clientX: 600, clientY: 100, pointerId: 1 })
    fireEvent.pointerMove(bar, { clientX: 70, clientY: 400, pointerId: 1 })
    expect(screen.getByTestId('console-snap-preview')).toHaveStyle({ left: '68px', width: `${Math.round(w / 2)}px` })

    fireEvent.pointerUp(bar, { clientX: 70, clientY: 400, pointerId: 1 })
    expect(screen.queryByTestId('console-snap-preview')).toBeNull()
    expect(screen.getByTestId(`console-window-${KEY}`)).toHaveStyle({ left: '68px', top: '0px', width: `${Math.round(w / 2)}px`, height: `${h}px` })
    vi.unstubAllGlobals()
  })

  it('dragged near the top, a window shows the layouts', () => {
    renderWithProviders(<Windows start={opened()} />)
    const bar = screen.getByText('QEMU 101 • pve1').parentElement as HTMLElement

    fireEvent.pointerDown(bar, { button: 0, clientX: 600, clientY: 300, pointerId: 1 })
    fireEvent.pointerMove(bar, { clientX: 300, clientY: 40, pointerId: 1 })
    expect(screen.getByTestId('console-snap-layouts')).toBeInTheDocument()

    fireEvent.pointerMove(bar, { clientX: 600, clientY: 400, pointerId: 1 })
    expect(screen.queryByTestId('console-snap-layouts')).toBeNull()
  })

  it('in the demo, a console shows a simulated screen instead of connecting', () => {
    vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'true')
    renderWithProviders(<Windows start={opened({ type: 'status', key: KEY, name: 'web-prod-01' })} />)

    expect(frame()).toBeNull()
    expect(screen.getByText(/web-prod-01 login:/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open in a new window' })).toBeNull()
    vi.unstubAllEnvs()
  })
})

describe('ConsoleWindow for a vDC tenant: it neither chooses nor reads its hosts', () => {
  it('titles its window and labels its console page without the host', () => {
    vdcTenant.value = true
    renderWithProviders(<Windows start={opened()} />)
    const bar = screen.getByTestId(`console-window-${KEY}`)

    expect(bar).toHaveTextContent('QEMU 101')
    expect(bar).not.toHaveTextContent('pve1')
    expect(frame().getAttribute('src')).toBe('/novnc/console.html?connId=c&type=qemu&node=pve1&vmid=101&embedded=1&nohost=1')

    fromFrame(frame().contentWindow, { source: 'proxcenter-console', type: 'status', name: 'web-01', status: 'running' })
    expect(screen.getByText('web-01 • QEMU 101')).toBeInTheDocument()
  })

  it('the labels drop the host only when asked to', () => {
    const spice = { name: 'db-01', type: 'qemu' as const, vmid: '102', node: 'pve2', protocol: 'spice' as const }

    expect(consoleFullTitle(spice)).toBe('db-01 • SPICE 102 • pve2')
    expect(consoleFullTitle(spice, true)).toBe('db-01 • SPICE 102')
    expect(consoleFullTitle({ type: 'lxc', vmid: '102', node: 'pve2', protocol: 'novnc' }, true)).toBe('LXC 102')
    expect(protocolLabel(spice)).toBe('SPICE · pve2')
    expect(protocolLabel(spice, true)).toBe('SPICE')
    expect(protocolLabel({ node: 'pve2', protocol: 'novnc' }, true)).toBe('noVNC')
  })
})

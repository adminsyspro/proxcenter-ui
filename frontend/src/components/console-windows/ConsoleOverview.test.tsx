/**
 * The overview: every console in a grid over a blurred page. A click on one
 * brings it to the front and closes the overview; Escape or a click on the
 * blur closes it and changes nothing. A console with no connection shows the
 * guest's last screenshot (QEMU) or a hint to reconnect (LXC).
 */
import { useEffect } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'

import enMessages from '@/messages/en.json'
import { frontWindow } from '@/lib/console/windows'

import { ConsoleWindowsProvider, useConsoleWindows } from './ConsoleWindowsProvider'

vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { user: { id: 'u1' } }, status: 'authenticated' }) }))

let api: ReturnType<typeof useConsoleWindows>
/** Hands the test the provider's value after each render. */
function Probe() {
  const value = useConsoleWindows()

  useEffect(() => { api = value })

  return null
}

const mount = () => render(
  <NextIntlClientProvider locale='en' messages={enMessages as Record<string, unknown>}>
    <ConsoleWindowsProvider><Probe /></ConsoleWindowsProvider>
  </NextIntlClientProvider>
)

const openTwo = () => act(() => {
  api.openConsole({ connId: 'c', type: 'qemu', node: 'pve1', vmid: '101' })
  api.openConsole({ connId: 'c', type: 'lxc', node: 'pve2', vmid: '200' })
  api.dispatch({ type: 'overview', open: true })
})

afterEach(() => {
  cleanup()
  window.sessionStorage.clear()
})

describe('ConsoleOverview', () => {
  it('shows every console, minimized ones included, with its label', () => {
    mount()
    act(() => {
      api.openConsole({ connId: 'c', type: 'qemu', node: 'pve1', vmid: '101' })
      api.dispatch({ type: 'minimize', key: 'c:qemu:101', now: 0 })
      api.dispatch({ type: 'overview', open: true })
    })

    expect(screen.getByTestId('console-window-c:qemu:101')).toHaveStyle({ visibility: 'visible' })
    expect(screen.getByTestId('console-overview-label-c:qemu:101')).toHaveTextContent('VM 101')
    expect(screen.getByTestId('console-overview-label-c:qemu:101')).toHaveTextContent('noVNC · pve1')
  })

  it('escape closes the overview without changing the front window', () => {
    mount()
    openTwo()
    const front = frontWindow(api.state)?.key

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(api.state.overview).toBe(false)
    expect(frontWindow(api.state)?.key).toBe(front)
  })

  it('a click on the blur closes the overview without changing the front window', () => {
    mount()
    openTwo()
    const front = frontWindow(api.state)?.key

    fireEvent.click(screen.getByTestId('console-overview'))
    expect(api.state.overview).toBe(false)
    expect(frontWindow(api.state)?.key).toBe(front)
  })

  it('clicking a tile brings that console to the front and closes the overview', () => {
    mount()
    openTwo()

    fireEvent.click(screen.getByTestId('console-window-c:qemu:101'))
    expect(api.state.overview).toBe(false)
    expect(frontWindow(api.state)?.key).toBe('c:qemu:101')
  })

  it('the cross under a tile closes that console', () => {
    mount()
    openTwo()

    fireEvent.click(screen.getByRole('button', { name: 'Close CT 200' }))
    expect(api.state.windows.map(w => w.key)).toEqual(['c:qemu:101'])
    expect(api.state.overview).toBe(true)
  })

  it('an idle qemu tile shows the screenshot, an idle lxc tile shows the reconnect hint', () => {
    mount()
    act(() => {
      api.dispatch({
        type: 'restore',
        windows: [
          { connId: 'c', type: 'qemu', node: 'pve1', vmid: '101', protocol: 'novnc', x: 0, y: 0, w: 800, h: 600, z: 1, minimized: true, maximized: false },
          { connId: 'c', type: 'lxc', node: 'pve2', vmid: '200', protocol: 'novnc', x: 0, y: 0, w: 800, h: 600, z: 2, minimized: true, maximized: false },
        ],
      })
      api.dispatch({ type: 'overview', open: true })
    })

    const shot = screen.getByTestId('console-window-c:qemu:101').querySelector('img')
    expect(shot).toHaveAttribute('src', '/api/v1/connections/c/guests/qemu/pve1/101/screenshot')
    expect(screen.getByTestId('console-window-c:lxc:200')).toHaveTextContent('Disconnected, click to reconnect')
    expect(screen.getByTestId('console-window-c:lxc:200').querySelector('img')).toBeNull()
  })

  it('no overview is drawn while it is closed', () => {
    mount()
    act(() => { api.openConsole({ connId: 'c', type: 'qemu', node: 'pve1', vmid: '101' }) })

    expect(screen.queryByTestId('console-overview')).toBeNull()
  })

  it('a button closes every console at once', () => {
    mount()
    openTwo()

    fireEvent.click(screen.getByRole('button', { name: 'Close all consoles' }))

    expect(api.state.windows).toEqual([])
    expect(screen.queryByTestId('console-overview')).toBeNull()
  })
})

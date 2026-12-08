/**
 * The console windows of a tab: restored after a reload for the same user
 * only, saved as they change, and a plain popup where no provider is mounted.
 */
import { useEffect } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'

import enMessages from '@/messages/en.json'
import { CONSOLE_WINDOWS_STORAGE_KEY } from '@/lib/console/windowsStorage'

import { ConsoleWindowsProvider, useConsoleWindows, useOpenConsole } from './ConsoleWindowsProvider'

const h = vi.hoisted(() => ({ session: { data: { user: { id: 'u1' } }, status: 'authenticated' } as any }))
vi.mock('next-auth/react', () => ({ useSession: () => h.session }))

const saved = (user: string) => JSON.stringify({
  v: 1,
  user,
  windows: [{ connId: 'c', type: 'qemu', node: 'pve1', vmid: '101', protocol: 'novnc', x: 0, y: 0, w: 800, h: 600, z: 1, minimized: true, maximized: false }],
})

let api: ReturnType<typeof useConsoleWindows>
/** Hands the test the provider's value after each render. */
function Probe() {
  const value = useConsoleWindows()

  useEffect(() => { api = value })

  return <output data-testid='keys'>{value.state.windows.map(w => w.key).join(',')}</output>
}

let opener: ReturnType<typeof useOpenConsole>
let openerRenders = 0
/** A page that only opens consoles, as the inventory does. */
function Opener() {
  const openConsole = useOpenConsole()

  openerRenders++
  useEffect(() => { opener = openConsole })

  return null
}

const tree = (withProvider: boolean) => (
  <NextIntlClientProvider locale='en' messages={enMessages as Record<string, unknown>}>
    {withProvider ? <ConsoleWindowsProvider><Probe /><Opener /></ConsoleWindowsProvider> : <><Probe /><Opener /></>}
  </NextIntlClientProvider>
)
const mount = (withProvider = true) => render(tree(withProvider))

afterEach(() => {
  cleanup()
  h.session = { data: { user: { id: 'u1' } }, status: 'authenticated' }
  window.sessionStorage.clear()
  vi.restoreAllMocks()
})

describe('ConsoleWindowsProvider', () => {
  it('restores the saved windows of the same user', () => {
    window.sessionStorage.setItem(CONSOLE_WINDOWS_STORAGE_KEY, saved('u1'))
    const { getByTestId } = mount()

    expect(getByTestId('keys')).toHaveTextContent('c:qemu:101')
  })

  it("does not restore another user's windows", () => {
    window.sessionStorage.setItem(CONSOLE_WINDOWS_STORAGE_KEY, saved('u2'))
    const { getByTestId } = mount()

    expect(getByTestId('keys')).toHaveTextContent('')
  })

  it('saves a window it opens', () => {
    mount()
    act(() => api.openConsole({ connId: 'c', type: 'lxc', node: 'pve2', vmid: '200' }))

    expect(window.sessionStorage.getItem(CONSOLE_WINDOWS_STORAGE_KEY)).toContain('"vmid":"200"')
  })

  it('useConsoleWindows outside the provider opens a popup', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    mount(false)
    api.openConsole({ connId: 'c', type: 'qemu', node: 'pve1', vmid: '101' })

    expect(open).toHaveBeenCalledWith('/novnc/console.html?connId=c&type=qemu&node=pve1&vmid=101', 'console-101', expect.any(String))
  })

  it("drops the previous user's windows when the session changes to another user", () => {
    window.sessionStorage.setItem(CONSOLE_WINDOWS_STORAGE_KEY, saved('u1'))
    const { getByTestId, rerender } = mount()
    expect(getByTestId('keys')).toHaveTextContent('c:qemu:101')

    h.session = { data: { user: { id: 'u2' } }, status: 'authenticated' }
    rerender(tree(true))

    expect(getByTestId('keys')).toHaveTextContent('')
    expect(window.sessionStorage.getItem(CONSOLE_WINDOWS_STORAGE_KEY)).toBeNull()
  })

  it('a page that only opens consoles does not render again when a window moves', () => {
    mount()
    act(() => opener({ connId: 'c', type: 'qemu', node: 'pve1', vmid: '101' }))
    const before = openerRenders

    act(() => api.dispatch({ type: 'move', key: 'c:qemu:101', x: 300, y: 200 }))

    expect(openerRenders).toBe(before)
  })

  it('useOpenConsole outside the provider opens a popup', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    mount(false)
    opener({ connId: 'c', type: 'lxc', node: 'pve1', vmid: '200' })

    expect(open).toHaveBeenCalledWith('/novnc/console.html?connId=c&type=lxc&node=pve1&vmid=200', 'console-200', expect.any(String))
  })

  it('a maximized window starts right of the side menu', () => {
    vi.stubGlobal('ResizeObserver', class { constructor(private cb: () => void) {} observe() { this.cb() } disconnect() {} })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { right: this.classList.contains('ts-vertical-nav-root') ? 68 : 0 } as DOMRect
    })
    render(
      <NextIntlClientProvider locale='en' messages={enMessages as Record<string, unknown>}>
        <ConsoleWindowsProvider><nav className='ts-vertical-nav-root' /><Probe /></ConsoleWindowsProvider>
      </NextIntlClientProvider>
    )
    act(() => api.openConsole({ connId: 'c', type: 'qemu', node: 'pve1', vmid: '101' }))
    act(() => api.dispatch({ type: 'toggleMaximize', key: 'c:qemu:101' }))

    expect(document.querySelector('[data-testid="console-window-c:qemu:101"]')).toHaveStyle({ left: '68px' })
    vi.unstubAllGlobals()
  })

  it('in the demo, a new tab starts with a few consoles minimized in the task bar', () => {
    vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'true')
    const { getByTestId } = mount()

    expect(api.state.windows.length).toBeGreaterThanOrEqual(3)
    expect(api.state.windows.every(w => w.minimized && w.link === 'idle')).toBe(true)
    expect(getByTestId('keys')).toHaveTextContent('demo-pve-cluster-001:qemu:100')
    vi.unstubAllEnvs()
  })

  it('in the demo, consoles the visitor closed do not come back on reload', () => {
    vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'true')
    const first = mount()

    act(() => api.dispatch({ type: 'closeAll' }))
    first.unmount()
    const { getByTestId } = mount()

    expect(getByTestId('keys')).toHaveTextContent('')
    vi.unstubAllEnvs()
  })
})

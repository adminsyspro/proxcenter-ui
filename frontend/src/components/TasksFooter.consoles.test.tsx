/**
 * The console windows in the task bar: one entry per console after the task
 * counters, a click on it never unfolds the task panel, and a bar the user
 * hid comes back while a console is open (else a minimized console could not
 * be reached).
 */
import React, { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'

import { ConsoleWindowsProvider, useConsoleWindows } from '@/components/console-windows/ConsoleWindowsProvider'

import TasksFooter from './TasksFooter'
import { TASKBAR_HEIGHT_VAR } from './taskbarHeight'

vi.mock('next-intl', () => ({
  useTranslations: (ns?: string) => (key: string) => (ns ? `${ns}.${key}` : key),
  useLocale: () => 'en',
}))
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { user: { id: 'u1' } }, status: 'authenticated' }) }))
vi.mock('@/contexts/ProxCenterTasksContext', () => ({
  useProxCenterTasks: () => ({ tasks: [], clearDone: vi.fn(), restoreTask: vi.fn() }),
}))
vi.mock('@/hooks/useSharedTasks', () => ({ useSharedTasks: () => ({ data: undefined }) }))
vi.mock('@/hooks/useTaskEvents', () => ({
  useTaskEvents: () => ({ data: { data: [] }, mutate: vi.fn(), isLoading: false }),
}))
vi.mock('@/contexts/LicenseContext', () => ({ useLicense: () => ({ isEnterprise: true }) }))
vi.mock('@/hooks/useJobs', () => ({ useJobs: () => ({ data: undefined }) }))
vi.mock('@/hooks/useActiveBulkBatches', () => ({ useActiveBulkBatches: () => ({ data: undefined }) }))
vi.mock('@/hooks/useRefreshInterval', () => ({ useRefreshInterval: () => 0 }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@mui/x-data-grid', () => ({ DataGrid: () => <div data-testid="datagrid" /> }))
vi.mock('./TaskDetailDialog', () => ({ default: () => null }))
vi.mock('@/components/tasks/JobDetailDialog', () => ({ default: () => null }))

let api: ReturnType<typeof useConsoleWindows>
/** Hands the test the provider's value after each render. */
function Probe() {
  const value = useConsoleWindows()

  useEffect(() => { api = value })

  return <output data-testid="overview">{String(value.state.overview)}</output>
}

const mount = () => render(<ConsoleWindowsProvider><Probe /><TasksFooter /></ConsoleWindowsProvider>)
const openTwo = () => act(() => {
  api.openConsole({ connId: 'c', type: 'qemu', node: 'pve1', vmid: '101' })
  api.openConsole({ connId: 'c', type: 'lxc', node: 'pve1', vmid: '200' })
})
const entry = (name: string) => screen.getByRole('button', { name })
const windowOf = (key: string) => screen.getByTestId(`console-window-${key}`)

beforeEach(() => {
  window.localStorage.clear()
  window.sessionStorage.clear()
})
afterEach(() => {
  cleanup()
  document.documentElement.style.removeProperty(TASKBAR_HEIGHT_VAR)
})

describe('TasksFooter console entries', () => {
  it('renders no console section without consoles', () => {
    mount()

    expect(screen.queryByRole('toolbar', { name: 'consoleWindows.bar' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'consoleWindows.overview' })).toBeNull()
  })

  it('lists one entry per open console', () => {
    mount()
    openTwo()

    expect(screen.getByRole('toolbar', { name: 'consoleWindows.bar' })).toBeInTheDocument()
    expect(entry('VM 101')).toBeInTheDocument()
    expect(entry('CT 200')).toBeInTheDocument()
  })

  it('clicking a console entry does not expand the task panel', () => {
    mount()
    openTwo()
    fireEvent.click(entry('VM 101'))

    expect(screen.getByRole('button', { name: 'tasks.expand' })).toBeInTheDocument()
  })

  it('clicking the front entry minimizes it, clicking it again restores it', () => {
    mount()
    openTwo()

    fireEvent.click(entry('CT 200'))
    expect(windowOf('c:lxc:200')).toHaveAttribute('data-minimized', 'true')
    fireEvent.click(entry('CT 200'))
    expect(windowOf('c:lxc:200')).toHaveAttribute('data-minimized', 'false')
  })

  it('the close cross of an entry closes its console', () => {
    mount()
    openTwo()
    // The cross next to the CT 200 entry, in the bar (the window has its own).
    fireEvent.click(within(entry('CT 200').parentElement!).getByRole('button', { name: 'consoleWindows.close' }))

    expect(screen.queryByRole('button', { name: 'CT 200' })).toBeNull()
    expect(entry('VM 101')).toBeInTheDocument()
  })

  it('the overview button opens the overview', () => {
    mount()
    openTwo()
    fireEvent.click(screen.getByRole('button', { name: 'consoleWindows.overview' }))

    expect(screen.getByTestId('overview')).toHaveTextContent('true')
  })

  it('a hidden task bar comes back while a console is open', () => {
    window.localStorage.setItem('tasksFooterHidden', 'true')
    mount()
    expect(screen.getByRole('button', { name: 'tasks.showTasks' })).toBeInTheDocument()

    openTwo()
    expect(screen.getByRole('toolbar', { name: 'consoleWindows.bar' })).toBeInTheDocument()
    // The user's choice is kept: closing the consoles hides the bar again.
    expect(window.localStorage.getItem('tasksFooterHidden')).toBe('true')
    act(() => {
      api.dispatch({ type: 'close', key: 'c:qemu:101' })
      api.dispatch({ type: 'close', key: 'c:lxc:200' })
    })
    expect(screen.getByRole('button', { name: 'tasks.showTasks' })).toBeInTheDocument()
  })

  it('a maximized console stops at the measured top of the task bar', () => {
    vi.stubGlobal('ResizeObserver', class { constructor(private cb: () => void) {} observe() { this.cb() } disconnect() {} })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ height: 38 } as DOMRect)
    mount()
    openTwo()
    act(() => api.dispatch({ type: 'toggleMaximize', key: 'c:qemu:101' }))

    expect(windowOf('c:qemu:101')).toHaveStyle({ height: 'calc(100% - 38px)' })
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })
})

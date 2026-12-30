import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// Stable values across renders: `t` and the access sit in memo dependencies.
const h = vi.hoisted(() => ({
  t: (key: string) => key,
  push: (() => {}) as (url: string) => void,
  router: { push: (url: string) => h.push(url) },
  access: {} as Record<string, unknown>
}))

vi.mock('next-intl', () => ({ useTranslations: () => h.t }))
vi.mock('next/navigation', () => ({ useRouter: () => h.router }))
vi.mock('@/contexts/RBACContext', () => ({ useRBAC: () => ({ isAdmin: true }) }))
vi.mock('@/@menu/menuAccess', async importOriginal => ({ ...(await importOriginal<object>()), useMenuAccess: () => h.access }))

import CommandPalette from './CommandPalette'

const access = {
  ready: true, hasAnyPermission: () => true, hasGlobalPermission: () => true, hasFeature: () => true, hasVdc: false,
  isProviderTenant: true, isVdcTenant: false, infraScoped: true
}

const GUESTS = [
  { vmid: 101, name: 'web-01', node: 'pve1', type: 'qemu', status: 'running', connId: 'c1', connectionName: 'PROD', ips: ['10.0.0.5'], staleIps: ['10.0.0.5'] },
  { vmid: 102, node: 'pve2', type: 'lxc', status: 'stopped', connId: 'c1', macs: ['BC:24:11:AA:BB:CC'] }
]

const INVENTORY = {
  clusters: [{ id: 'c1', name: 'PROD', nodes: [{ node: 'pve1', status: 'online' }] }, { id: 'c2', name: 'EMPTY' }],
  pbsServers: [
    { id: 'pbs1', name: 'backup-a', status: 'online', version: '4.0', stats: { datastoreCount: 2 } },
    { id: 'pbs2', name: 'backup-b', status: 'offline' }
  ]
}

let vmsAnswers: unknown[]
let fetchMock: ReturnType<typeof vi.fn<(url: string) => Promise<unknown>>>

beforeEach(() => {
  h.push = vi.fn()
  h.access = access
  vmsAnswers = [{ data: { vms: GUESTS } }]
  Element.prototype.scrollIntoView = vi.fn()
  fetchMock = vi.fn(async (url: string) => ({
    ok: true,
    json: async () => (url === '/api/v1/vms' ? (vmsAnswers.length > 1 ? vmsAnswers.shift() : vmsAnswers[0]) : { data: INVENTORY })
  }))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function open(onClose = vi.fn()) {
  const view = render(<CommandPalette open onClose={onClose} />)
  await waitFor(() => expect(screen.queryByText('loadingVms')).toBeNull())

  return { ...view, onClose }
}

const type = (value: string) => fireEvent.change(screen.getByPlaceholderText('placeholder'), { target: { value } })
const key = (name: string) => fireEvent.keyDown(screen.getByPlaceholderText('placeholder'), { key: name })

describe('CommandPalette', () => {
  it('lists the pages and the actions before any search', async () => {
    await open()

    expect(screen.getByText('navigation.dashboard')).toBeTruthy()
    expect(screen.getByText('goToSettings')).toBeTruthy()
    expect(screen.queryByText('web-01')).toBeNull()
  })

  it('finds a guest by address, says why, and opens it', async () => {
    const { onClose } = await open()
    type('10.0.0.5')

    expect(screen.getByText(/10\.0\.0\.5 • lastKnownIp/)).toBeTruthy()
    fireEvent.click(screen.getByText('web-01'))

    expect(h.push).toHaveBeenCalledWith('/infrastructure/inventory?vmid=101&connId=c1&node=pve1&type=qemu')
    expect(onClose).toHaveBeenCalled()
  })

  it('names a guest without a name after its vmid, found by MAC', async () => {
    await open()
    type('bc2411')

    expect(screen.getByText('VM 102')).toBeTruthy()
    expect(screen.getByText('MAC')).toBeTruthy()
  })

  it('lists the nodes with their cluster, and the PBS servers with their datastores', async () => {
    await open()
    type('pve1')
    fireEvent.click(screen.getByText('pve1'))
    expect(h.push).toHaveBeenCalledWith('/infrastructure/inventory?selectType=node&selectId=c1%3Apve1')

    type('backup')
    expect(screen.getByText('2 datastores')).toBeTruthy()
    expect(screen.getByText('v4.0')).toBeTruthy()
    fireEvent.click(screen.getByText('backup-b'))
    expect(h.push).toHaveBeenLastCalledWith('/infrastructure/inventory?selectType=pbs&selectId=pbs2')
  })

  it('hides the hosts from a vDC tenant', async () => {
    h.access = { ...access, isProviderTenant: false, isVdcTenant: true }
    await open()
    type('pve1')

    expect(screen.queryByText('nodes')).toBeNull()
  })

  it('walks the results with the arrows, wrapping at both ends, and opens with Enter', async () => {
    await open()
    type('backup-')

    key('ArrowUp')
    key('ArrowDown')
    key('ArrowDown')
    key('Enter')

    expect(h.push).toHaveBeenCalledWith('/infrastructure/inventory?selectType=pbs&selectId=pbs2')
  })

  it('says so when nothing matches', async () => {
    await open()
    type('zzzzqqq')

    expect(screen.getByText('noResults')).toBeTruthy()
    key('Enter')
    expect(h.push).not.toHaveBeenCalled()
  })

  it('asks again while the address index warms up, then serves the cache', async () => {
    vi.useFakeTimers()
    vmsAnswers = [{ data: { vms: [], ipIndexWarming: true } }, { data: { vms: GUESTS } }]
    const calls = () => fetchMock.mock.calls.filter(c => c[0] === '/api/v1/vms').length
    const view = render(<CommandPalette open onClose={() => {}} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(calls()).toBe(1)

    await act(async () => { await vi.advanceTimersByTimeAsync(4000) })
    expect(calls()).toBe(2)
    type('web-01')
    expect(screen.getByText('web-01')).toBeTruthy()

    view.rerender(<CommandPalette open={false} onClose={() => {}} />)
    view.rerender(<CommandPalette open onClose={() => {}} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(calls()).toBe(2)
    expect(fetchMock.mock.calls.filter(c => c[0] === '/api/v1/inventory')).toHaveLength(1)
  })

  it('still offers the pages when both lists fail', async () => {
    fetchMock.mockRejectedValue(new Error('down'))
    await open()

    expect(screen.getByText('navigation.dashboard')).toBeTruthy()
  })
})

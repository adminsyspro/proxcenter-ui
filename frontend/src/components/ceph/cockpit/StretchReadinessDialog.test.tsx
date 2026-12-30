import { createTheme, ThemeProvider } from '@mui/material/styles'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import en from '@/messages/en.json'
import type { CrushMap } from '@/lib/ceph/siteTolerance'
import type { CephInventory } from '@/lib/ceph/types'

import { jsonRes } from './hooks/testHelpers'
import StretchReadinessDialog from './StretchReadinessDialog'

const GIB = 2 ** 30
const osd = (id: number, host: string, over = {}) => ({ id, name: `osd.${id}`, host, up: true, in: true, deviceClass: 'nvme', totalBytes: 100 * GIB, ...over })

function inventory(nodes: string[], over: Record<string, unknown> = {}): CephInventory {
  return {
    hasCeph: true,
    pveNodes: nodes,
    pveNodeStatus: {},
    health: { status: 'HEALTH_OK', checks: [], numChecks: 0 },
    capacity: { rawUsedBytes: 90 * GIB },
    performance: {},
    pgs: { total: 33, states: [{ state_name: 'active+clean', count: 33 }] },
    osds: { list: [osd(0, 'n1'), osd(1, 'n2'), osd(2, 'n3'), osd(3, 'n4')] },
    monitors: { list: ['n1', 'n2', 'n3', 'n4', 'n5'].map((n, rank) => ({ name: n, host: n, rank, crushLocation: null, version: '20.2.1' })) },
    managers: { active: { name: 'n1', host: 'n1' }, standbys: [{ name: 'n3', host: 'n3' }] },
    mds: { total: 0, list: [] },
    pools: { list: [{ id: 1, name: 'vm', size: 3, minSize: 2, type: 'replicated', crushRule: 0, bytesUsed: 90 * GIB }] },
    crushTree: [],
    crushRules: [],
    stretch: { enabled: false, electionStrategy: 1 },
    ...over,
  } as unknown as CephInventory
}

const crushOf = (weights: number[]): CrushMap => ({
  types: ['osd', 'host', 'root'],
  rules: [],
  buckets: [
    ...weights.map((weight, i) => ({ id: i, name: `osd.${i}`, type: 'osd', children: [], weight })),
    ...weights.map((_, i) => ({ id: -2 - i, name: `n${i + 1}`, type: 'host', children: [i] })),
    { id: -1, name: 'default', type: 'root', children: weights.map((_, i) => -2 - i) },
  ],
})

const READING = { defaults: { size: 3, minSize: 2 }, latency: { pairs: ['n3', 'n4'].flatMap(to => ['n1', 'n2'].map(from => ({ from, to, avgMs: 0.812, maxMs: 1.44, lossPct: 0 }))), error: null },
  tieLatency: { pairs: ['n1', 'n2', 'n3', 'n4'].map(to => ({ from: 'n5', to, avgMs: 2.31, maxMs: 3.04, lossPct: 0 })), error: null }, tie: { node: 'n5', guests: [], resources: [], storages: [] }, links: 2 }
const NODES = ['n1', 'n2', 'n3', 'n4', 'n5']
const fetchMock = vi.fn()

function serve({ inv = inventory(NODES), crush = crushOf([1, 1, 1, 1]), reading = READING as unknown } = {}) {
  fetchMock.mockImplementation(async (url: string) => {
    if (url.includes('/stretch-readiness')) return jsonRes(reading)
    return jsonRes(url.endsWith('/crush') ? crush : inv)
  })
}

function open(inv = inventory(NODES)) {
  render(
    <NextIntlClientProvider locale='en' timeZone='UTC' messages={en as Record<string, unknown>}>
      <ThemeProvider theme={createTheme()}>
        <StretchReadinessDialog conn='c1' inventory={inv} crush={crushOf([1, 1, 1, 1])} nearfull={0.85} onClose={vi.fn()} />
      </ThemeProvider>
    </NextIntlClientProvider>,
  )
}

function place(node: string, label: string) {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: `Site of ${node}` }))
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: label }))
}

const placeAll = () => Object.entries({ n1: 'Site A', n2: 'Site A', n3: 'Site B', n4: 'Site B', n5: 'Tie-breaker' }).forEach(([n, p]) => place(n, p))
const item = (id: string) => screen.getByTestId(`stretch-item-${id}`)
const run = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Check' }))
  await screen.findByTestId('stretch-verdict')
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  serve()
})
afterEach(() => {
  cleanup()
  fetchMock.mockReset()
  vi.unstubAllGlobals()
})

describe('StretchReadinessDialog', () => {
  it('reads nothing until both sites have a node and the check is run', () => {
    open()

    expect(screen.getByTestId('stretch-hint')).toHaveTextContent('Choose the site of each node')
    expect(screen.getByRole('button', { name: 'Check' })).toBeDisabled()
    place('n1', 'Site A')
    place('n3', 'Site B')
    expect(screen.getByTestId('stretch-hint')).toHaveTextContent('Run the check')
    expect(screen.getByRole('button', { name: 'Check' })).toBeEnabled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('says nothing blocks stretch mode, why, and what is left to do by hand', async () => {
    open()
    placeAll()
    await run()

    expect(fetchMock.mock.calls.map(c => c[0]).sort()).toEqual([
      '/api/v1/connections/c1/ceph', '/api/v1/connections/c1/ceph/crush', '/api/v1/connections/c1/ceph/stretch-readiness?a=n1%2Cn2&b=n3%2Cn4&tie=n5',
    ])
    expect(screen.getByTestId('stretch-verdict')).toHaveAttribute('data-level', 'warnings')
    expect(screen.getByTestId('stretch-verdict')).toHaveTextContent('Nothing blocks stretch mode, but 1 point deserves attention.')
    expect(item('hosts')).toHaveAttribute('data-state', 'warn')
    expect(item('hosts')).toHaveTextContent('with 3, a lost node could be rebuilt within its site')
    expect(item('pgs')).toHaveTextContent('All active+clean (33)')
    expect(item('health')).toHaveTextContent('HEALTH_OK')
    expect(item('tieLatency')).toHaveTextContent('2.3 ms on average, 3 ms at most (limit: 5 ms)')
    expect(item('tieGuests')).toHaveTextContent('None can run there')
    expect(item('links')).toHaveTextContent('2 links on every node')
    expect(item('mons')).toHaveTextContent('2 on site A, 2 on site B, 1 on the tie-breaker')
    expect(item('latency')).toHaveTextContent('0.81 ms on average, 1.4 ms at most (limit: 5 ms)')
    expect(item('room')).toHaveTextContent('Each site would be 30% full')
    expect(item('monLocations')).toHaveTextContent('0 of 5 done')
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled()
  })

  it('shows two weights apart when they differ by a hair, as an older Ceph refuses that', async () => {
    serve({ crush: crushOf([1, 1, 1, 0.99989]) })
    open()
    placeAll()
    await run()

    expect(screen.getByTestId('stretch-verdict')).toHaveTextContent('1 point to fix before enabling stretch mode.')
    expect(item('weight')).toHaveAttribute('data-state', 'fail')
    expect(item('weight')).toHaveTextContent('2 on site A, 1.99989 on site B: this version of Ceph wants the same weight')
  })

  it('follows a change of site at once, without another read, and drops the latency of the former sites', async () => {
    open()
    placeAll()
    await run()
    const calls = fetchMock.mock.calls.length

    place('n1', 'Site B')
    expect(item('latency')).toHaveTextContent('the sites have changed')
    expect(item('mons')).toHaveTextContent('1 on site A, 3 on site B')
    place('n1', 'Site A')
    expect(item('latency')).toHaveAttribute('data-state', 'ok')
    expect(fetchMock).toHaveBeenCalledTimes(calls)
  })

  it('shortens a long list of names and names the site that lacks a manager', async () => {
    const list = [...inventory(NODES).osds.list, ...[4, 5, 6, 7].map(i => osd(i, 'n1', { deviceClass: 'hdd' }))]

    serve({ inv: inventory(NODES, { osds: { list }, managers: { active: { host: 'n1' }, standbys: [] } }) })
    open()
    placeAll()
    await run()

    expect(item('flash')).toHaveTextContent('osd.4, osd.5, osd.6 and 1 more are hard disks')
    expect(item('managers')).toHaveTextContent('None on Site B')
    expect(screen.getByTestId('stretch-verdict')).toHaveAttribute('data-level', 'warnings')
  })

  it('gives each state its own icon, and its name to a screen reader', async () => {
    serve({ inv: inventory(NODES, { health: { status: 'HEALTH_ERR', checks: [{ name: 'OSD_FULL' }], numChecks: 1 } }), reading: { ...READING, links: 1, defaults: null } })
    open()
    placeAll()
    await run()

    const icon = (id: string) => within(item(id)).getByRole('img')

    expect(icon('mons')).toHaveClass('ri-checkbox-circle-fill')
    expect(icon('hosts')).toHaveClass('ri-alert-fill')
    expect(icon('links')).toHaveClass('ri-alert-fill')
    expect(icon('health')).toHaveClass('ri-close-circle-fill')
    expect(icon('poolSize')).toHaveClass('ri-question-line')
    expect(icon('rule')).toHaveClass('ri-checkbox-blank-circle-line')
    expect(new Set(['mons', 'hosts', 'health', 'poolSize'].map(id => icon(id).getAttribute('aria-label'))).size).toBe(4)
  })

  it('names what the cluster complains about, and what could run on the tie-breaker', async () => {
    serve({
      inv: inventory(NODES, { health: { status: 'HEALTH_WARN', checks: [{ name: 'MON_DISK_LOW' }], numChecks: 1 } }),
      reading: { ...READING, links: 1, tieLatency: { pairs: [], error: 'no-address' }, tie: { node: 'n5', guests: [], resources: [], storages: ['local', 'nfs'] } },
    })
    open()
    placeAll()
    await run()

    expect(item('health')).toHaveTextContent('HEALTH_WARN: MON_DISK_LOW')
    expect(item('tieGuests')).toHaveTextContent('Storages local, nfs can hold guests there')
    expect(item('tieLatency')).toHaveTextContent('the tie-breaker is offline')
    expect(item('links')).toHaveTextContent('Only 1 link')
  })

  it('says what was not checked instead of passing it', async () => {
    serve({ reading: { ...READING, defaults: null, latency: { pairs: [], error: 'ssh-disabled' } } })
    open()
    placeAll()
    await run()

    expect(screen.getByTestId('stretch-verdict')).toHaveTextContent('2 points could not be checked')
    expect(item('latency')).toHaveTextContent('SSH is not enabled')
    expect(item('poolSize')).toHaveTextContent('Not checked: could not be read')
  })

  it('drops the former answer when a new check fails', async () => {
    open()
    placeAll()
    await run()
    fetchMock.mockResolvedValue(jsonRes({ error: 'boom' }, 500))
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))

    expect(await screen.findByTestId('stretch-error')).toHaveTextContent('the cluster could not be read')
    expect(screen.queryByTestId('stretch-verdict')).toBeNull()
  })

  it('takes an empty CRUSH map for a failed read', async () => {
    serve({ crush: { types: [], rules: [], buckets: [] } })
    open()
    placeAll()
    fireEvent.click(screen.getByRole('button', { name: 'Check' }))

    expect(await screen.findByTestId('stretch-error')).toBeInTheDocument()
  })

  it.each([[[]], [{ ...READING, latency: {} }], [{ ...READING, defaults: { size: '3' } }], [{ ...READING, links: '2' }], [{ ...READING, tieLatency: {} }], [{ ...READING, tie: {} }]])('takes the answer %j for a failed read', async reading => {
    serve({ reading })
    open()
    placeAll()
    fireEvent.click(screen.getByRole('button', { name: 'Check' }))

    expect(await screen.findByTestId('stretch-error')).toBeInTheDocument()
  })

  it('starts from the sites the cluster declares', () => {
    const inv = inventory(NODES, { monitors: { list: [{ name: 'n5', host: 'n5', rank: 0, crushLocation: { datacenter: 'c' } }] } })
    const crush = crushOf([1, 1, 1, 1])

    crush.buckets.push({ id: -10, name: 'a', type: 'datacenter', children: [-2, -3] }, { id: -11, name: 'b', type: 'datacenter', children: [-4, -5] })
    render(
      <NextIntlClientProvider locale='en' timeZone='UTC' messages={en as Record<string, unknown>}>
        <StretchReadinessDialog conn='c1' inventory={inv} crush={crush} nearfull={0.85} onClose={vi.fn()} />
      </NextIntlClientProvider>,
    )

    expect(NODES.map(n => screen.getByRole('combobox', { name: `Site of ${n}` }).textContent)).toEqual(['Site A', 'Site A', 'Site B', 'Site B', 'Tie-breaker'])
  })

  it('pages the nodes of a large cluster', async () => {
    open(inventory(Array.from({ length: 23 }, (_, i) => `n${i + 1}`)))

    expect(screen.getAllByTestId('stretch-node')).toHaveLength(10)
    fireEvent.click(within(screen.getByTestId('stretch-pager')).getByRole('button', { name: /next/i }))
    fireEvent.click(within(screen.getByTestId('stretch-pager')).getByRole('button', { name: /next/i }))
    await waitFor(() => expect(screen.getAllByTestId('stretch-node').map(n => n.dataset.node)).toEqual(['n21', 'n22', 'n23']))
    fireEvent.click(within(screen.getByTestId('stretch-pager')).getByRole('button', { name: /prev/i }))
    expect(screen.getAllByTestId('stretch-node')).toHaveLength(10)
  })
})

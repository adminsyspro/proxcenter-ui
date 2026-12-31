import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { SWRConfig } from 'swr'

import { clusterNetworks, type CephNetworks } from '@/lib/ceph/serverNetworks'
import type { SiteLayout } from '@/lib/ceph/siteTolerance'
import type { CephInventory } from '@/lib/ceph/types'
import en from '@/messages/en.json'

import HostMap from './HostMap'

const NODES = ['a1', 'a2', 'b1', 'w1']
const inventoryOf = (off: string[] = [], osdsPerHost = 1) => ({
  pveNodes: NODES,
  pveNodeStatus: Object.fromEntries(NODES.map(n => [n, off.includes(n) ? 'offline' : 'online'])),
  osds: { list: ['a1', 'a2', 'b1'].flatMap((host, h) => Array.from({ length: osdsPerHost }, (_, i) => ({ id: h * osdsPerHost + i, name: `osd.${h * osdsPerHost + i}`, host, up: !off.includes(host), in: true, usedPct: 60 }))) },
  monitors: { list: [{ name: 'a1', host: 'a1', inQuorum: true, leader: true }, { name: 'w1', host: 'w1', inQuorum: true }] },
  managers: { active: { name: 'a1', host: 'a1' }, standbys: [] },
  mds: { list: [] },
}) as unknown as CephInventory
const layoutOf = (over: Partial<SiteLayout['sites'][number]> = {}): SiteLayout => ({
  type: 'datacenter', stretch: true, tiebreaker: 'w1',
  sites: [{ name: 'lyon', hosts: ['a1', 'a2'], osdIds: [0, 1], osdUp: 2, lost: false, nodes: 2, nodesUp: 2, ...over }, { name: 'paris', hosts: ['b1'], osdIds: [2], osdUp: 1, lost: false, nodes: 1, nodesUp: 1 }],
})
const ifaces = (i: number) => [{ iface: 'eno1', cidr: `10.1.0.${i}/24`, active: 1 }, { iface: 'eno2', cidr: `10.2.0.${i}/24`, active: 1 }]
const NETWORKS = clusterNetworks(
  { global: { 'public-network': '10.1.0.0/24', 'cluster-network': '10.2.0.0/24' } },
  NODES.map((node, i) => ({ node, ring0_addr: `10.1.0.${i + 1}` })),
  { a1: ifaces(1), a2: ifaces(2), b1: null, w1: ifaces(4).slice(0, 1) },
)
let networks: CephNetworks | null

beforeEach(() => {
  networks = NETWORKS
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: networks }), { status: networks ? 200 : 404 })))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function show({ inventory = inventoryOf(), layout = layoutOf(), onOpenOsd = vi.fn(), conn = 'c1' }: { inventory?: CephInventory; layout?: SiteLayout | null; onOpenOsd?: (id: number) => void; conn?: string | null } = {}) {
  render(
    <NextIntlClientProvider locale='en' messages={en} timeZone='UTC'>
      <SWRConfig value={{ provider: () => new Map() }}>
        <HostMap inventory={inventory} ratios={{ nearfull: 0.85, full: 0.95 }} onOpenOsd={onOpenOsd} view='servers' onViewChange={vi.fn()} conn={conn ?? undefined} sites={layout} />
      </SWRConfig>
    </NextIntlClientProvider>,
  )
}
const ready = () => screen.findByTestId('server-map')
const row = (name: string) => screen.getAllByTestId('server-row').find(r => r.dataset.server === name) as HTMLElement
const portsOf = (name: string) => within(row(name)).queryAllByTestId('server-port').map(p => `${p.dataset.net}:${p.dataset.state}`)

describe('server view', () => {
  it('draws the servers under their site and each port they have', async () => {
    show()
    await ready()

    expect(screen.getAllByTestId('server-frame').map(f => within(f).getAllByTestId('server-row').map(r => r.dataset.server))).toEqual([['a1', 'a2'], ['b1'], ['w1']])
    expect(screen.getAllByTestId('server-net').map(n => n.textContent)).toEqual(['Ceph public and Corosync network10.1.0.0/24', 'Ceph cluster network10.2.0.0/24'])
    // b1: not read; w1: carries no data, not on the cluster network.
    expect([portsOf('a1'), portsOf('a2'), portsOf('b1'), portsOf('w1')]).toEqual([['public:on', 'cluster:on'], ['public:on', 'cluster:on'], [], ['public:on']])
    expect(row('w1').textContent).toMatch(/Tie-breaker.*no OSD/)
  })

  it('shows a site that is off, its servers cut from every network', async () => {
    show({ inventory: inventoryOf(['a1', 'a2']), layout: layoutOf({ lost: true, osdUp: 0, nodesUp: 0 }) })
    await ready()

    const [lyon] = screen.getAllByTestId('server-frame')

    expect(lyon.dataset.dead).toBe('true')
    expect(lyon.textContent).toContain('0/2 servers')
    expect(portsOf('a1')).toEqual(['public:cut', 'cluster:cut'])
    expect(row('a1').textContent).toContain('1 OSD down out of 1')
  })

  it('lights no drive of a server that is off, even before Ceph sees it', async () => {
    const inventory = inventoryOf(['a2'])

    inventory.osds.list.forEach(o => { o.up = true })
    show({ inventory })
    await ready()

    const lit = (name: string) => within(row(name)).getByTestId('server-osd-led').dataset.lit

    expect([lit('a1'), lit('a2')]).toEqual(['true', 'false'])
    expect((row('a2').querySelector('.server-card') as HTMLElement).dataset.off).toBe('true')
  })

  it('does not call off a site whose storage alone is stopped', async () => {
    show({ layout: layoutOf({ lost: true, osdUp: 0, nodesUp: 1 }) })
    await ready()

    expect(screen.getAllByTestId('server-frame')[0].dataset.dead).toBe('false')
  })

  it('gives the addresses of a server on its cables, and why there is none', async () => {
    show()
    await ready()
    fireEvent.mouseOver(within(row('a2')).getByTestId('server-links'))

    expect((await screen.findByTestId('server-addresses')).textContent).toMatch(/10\.1\.0\.2.*10\.2\.0\.2eno2/)

    fireEvent.mouseLeave(within(row('a2')).getByTestId('server-links'))
    await waitFor(() => expect(screen.queryByTestId('server-addresses')).toBeNull())
    fireEvent.mouseOver(within(row('b1')).getByTestId('server-links'))
    expect((await screen.findByTestId('server-addresses')).textContent).toContain('could not be read')
  })

  it('gives the use of an OSD under the pointer, not the addresses of its server', async () => {
    show()
    await ready()
    fireEvent.mouseOver(within(row('a1')).getByTestId('server-osd'))

    const text = (await screen.findByTestId('osd-summary')).textContent

    expect(text).toMatch(/^osd\.\d+/)
    expect(text).toMatch(/\d+% used/)
    expect(screen.queryByTestId('server-addresses')).toBeNull()
  })

  it('does not call up an OSD whose server is off', async () => {
    const inventory = inventoryOf(['a2'])

    inventory.osds.list.forEach(o => { o.up = true })
    show({ inventory })
    await ready()
    fireEvent.mouseOver(within(row('a2')).getByTestId('server-osd'))

    expect((await screen.findByTestId('osd-summary')).textContent).toMatch(/ off/)
  })

  it('opens the sheet of an OSD', async () => {
    const onOpenOsd = vi.fn()

    show({ inventory: inventoryOf([], 9), onOpenOsd })
    await ready()
    fireEvent.click(screen.getByRole('button', { name: /^osd\.4/ }))

    expect(onOpenOsd).toHaveBeenCalledWith(4)
  })

  it('draws a cluster without sites in one frame', async () => {
    show({ layout: null })
    await ready()

    expect(screen.getAllByTestId('server-frame')).toHaveLength(1)
    expect(screen.getAllByTestId('server-column')).toHaveLength(2)
  })

  it('still shows the servers when the networks cannot be read', async () => {
    networks = null
    show()

    expect((await screen.findByTestId('server-map-note')).textContent).toBe('The networks could not be read.')
    expect(screen.getAllByTestId('server-row')).toHaveLength(4)
    expect(screen.queryAllByTestId('server-port')).toHaveLength(0)
  })

  it('says which networks were not read', async () => {
    networks = { nets: [], nodes: {}, unread: ['ceph', 'corosync'] }
    show()
    await ready()

    expect(screen.getAllByTestId('server-map-note')).toHaveLength(2)
  })

  it('is not offered without a connection', () => {
    show({ conn: null })

    expect(screen.queryByTestId('host-map-view-servers')).toBeNull()
    expect(screen.queryByTestId('server-map')).toBeNull()
  })
})

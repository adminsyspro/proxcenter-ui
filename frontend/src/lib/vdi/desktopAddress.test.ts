import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ pveFetch: vi.fn<(...a: any[]) => Promise<any>>() }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: m.pveFetch }))
vi.mock('@/lib/db/prisma', () => ({ prisma: {} }))

const { _impl: infra } = await import('@/lib/guestFileRestore/guestAddresses')
const { _resetInfrastructure } = await import('./infrastructure')
const { _impl, ADDRESS_POLL_LIMIT_MS, desktopAddress, ROUTE_DEADLINE_MS, waitForDesktopAddress } = await import('./desktopAddress')

const iface = (name: string, ...ips: string[]) => ({ name, 'ip-addresses': ips.map(ip => ({ 'ip-address': ip, 'ip-address-type': ip.includes(':') ? 'ipv6' : 'ipv4' })) })
const agent = (...ips: string[]) => ({ result: [iface('lo', '127.0.0.1', '::1'), iface('eth0', ...ips)] })
const conn = { id: 'c1' } as any
const hosts = vi.fn<(tenantIds?: string[]) => Promise<string[]>>()
infra.infrastructureHosts = hosts
infra.localAddresses = () => ['127.0.0.1', '10.42.0.9']

beforeEach(() => {
  _resetInfrastructure()
  m.pveFetch.mockReset()
  hosts.mockReset().mockResolvedValue(['10.42.0.101', '2001:db8::101'])
})
afterEach(() => { vi.restoreAllMocks() })

describe('desktopAddress', () => {
  const read = (networks: string[], ...ips: string[]) => {
    m.pveFetch.mockResolvedValue(agent(...ips))
    return desktopAddress(conn, 'pve1', 28601, { tenantId: 't1', networks })
  }

  it('returns the first IPv4 of the guest agent answer that is in a network of the pool', async () => {
    expect(await read(['10.42.0.224/27'], 'fe80::1', '192.168.1.5', '10.42.0.230', '10.42.0.231')).toEqual({ address: '10.42.0.230' })
    expect(m.pveFetch).toHaveBeenCalledWith(conn, '/nodes/pve1/qemu/28601/agent/network-get-interfaces', {})
  })

  it('prefers an IPv4 to an IPv6 reported before it, and gives a lone IPv6 in its short form', async () => {
    expect(await read(['fd00::/64', '10.0.20.0/24'], 'fd00::1f', '10.0.20.31')).toEqual({ address: '10.0.20.31' })
    expect(await read(['fd00::/64', '10.0.20.0/24'], 'fd00::1f', '10.0.21.31')).toEqual({ address: 'fd00::1f' })
  })

  it('refuses what is outside the networks of the pool, and lists it', async () => {
    expect(await read(['10.42.0.224/27'], '192.168.1.5', 'fe80::1', '2001:db8::5')).toEqual({ address: null, refused: ['192.168.1.5', '2001:db8::5'] })
  })

  it('compares and lists the first 256 addresses only', async () => {
    const ips = Array.from({ length: 300 }, (_, i) => `192.168.${i >> 8}.${i & 255}`)
    expect(await read(['10.42.0.224/27'], ...ips, '10.42.0.230')).toEqual({ address: null, refused: ips.slice(0, 256) })
  })

  it('refuses everything without networks', async () => {
    expect(await read([], '10.0.20.31')).toEqual({ address: null, refused: ['10.0.20.31'] })
  })

  it('refuses an address of the infrastructure inside the networks, and takes the next one', async () => {
    expect(await read(['10.42.0.0/24'], '10.42.0.101', '10.42.0.9')).toEqual({ address: null, refused: ['10.42.0.101', '10.42.0.9'] })
    expect(await read(['10.42.0.0/24'], '10.42.0.101', '10.42.0.230')).toEqual({ address: '10.42.0.230' })
    expect(await read(['2001:db8::/64'], '2001:db8:0:0::101')).toEqual({ address: null, refused: ['2001:db8::101'] })
  })

  it('compares with the infrastructure of the provider and of the tenant of the pool', async () => {
    await read(['10.42.0.0/24'], '10.42.0.230')
    expect(hosts).toHaveBeenCalledExactlyOnceWith(['default', 't1'])
  })

  it.each(['::ffff:10.42.0.101', '::ffff:a2a:65', '0:0:0:0:0:FFFF:0a2a:0065'])('refuses %s, the IPv4-mapped form of a node address, like the IPv4 one', async mapped => {
    expect(await read(['10.42.0.0/24'], mapped)).toEqual({ address: null, refused: ['10.42.0.101'] })
    expect(await read(['10.42.0.0/24', '::/0'], mapped)).toEqual({ address: null, refused: ['10.42.0.101'] })
  })

  it('reads an IPv4-mapped IPv6 address as the IPv4 host', async () => {
    expect(await read(['10.0.0.0/24'], '::ffff:10.0.0.1')).toEqual({ address: '10.0.0.1' })
  })

  it('refuses every routable address when those of the infrastructure cannot be read', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    hosts.mockRejectedValue(new Error('db down'))
    expect(await read(['10.42.0.224/27'], '10.42.0.230', '192.168.1.5', 'fe80::1')).toEqual({ address: null, refused: ['10.42.0.230', '192.168.1.5'] })
    expect(log).toHaveBeenCalledWith('[vdi] infrastructure addresses unreadable: db down')
  })

  it('refuses nothing when nothing routable was reported, a scoped link-local address included', async () => {
    expect(await read(['0.0.0.0/0', '::/0'], 'fe80::1', 'fe80::1%eth0', '169.254.1.1')).toEqual({ address: null, refused: [] })
    expect(hosts).not.toHaveBeenCalled()
  })

  it('refuses nothing on a PVE error', async () => {
    m.pveFetch.mockRejectedValue(new Error('PVE 500 agent not running'))
    expect(await desktopAddress(conn, 'pve1', 28601, { tenantId: 't1', networks: ['10.0.20.0/24'] })).toEqual({ address: null, refused: [] })
  })
})

describe('waitForDesktopAddress', () => {
  let clock = 0
  const networks = ['10.42.0.224/27']
  const wait = (justStarted: boolean) => waitForDesktopAddress(conn, 'pve1', 28601, { justStarted, routeStart: 0, tenantId: 't1', networks })
  beforeEach(() => {
    clock = 0
    vi.spyOn(_impl, 'now').mockImplementation(() => clock)
    vi.spyOn(_impl, 'sleep').mockImplementation(async ms => { clock += ms })
  })

  it('goes on after a start while only refused addresses show', async () => {
    m.pveFetch.mockResolvedValueOnce(agent('192.168.1.5')).mockResolvedValueOnce(agent('192.168.1.5')).mockResolvedValue(agent('192.168.1.5', '10.42.0.230'))
    expect(await wait(true)).toEqual({ address: '10.42.0.230' })
    expect(m.pveFetch).toHaveBeenCalledTimes(3)
  })

  it('answers the refused addresses at the limit, even when the last read says nothing', async () => {
    m.pveFetch.mockImplementation(async () => {
      if (clock > 20_000) throw new Error('PVE agent timeout')
      return agent('192.168.1.5')
    })
    expect(await wait(true)).toEqual({ address: null, refused: ['192.168.1.5'] })
    expect(clock).toBe(24_000)
  })

  it('reads the agent of a desktop just started every 2 s until the limit, and refuses nothing when it never answers', async () => {
    m.pveFetch.mockRejectedValue(new Error('PVE 500 QEMU guest agent is not running'))
    expect(await wait(true)).toEqual({ address: null, refused: [] })
    expect(clock).toBe(24_000)
    expect(vi.mocked(_impl.sleep)).toHaveBeenCalledWith(2_000, undefined)
  })

  it('stops at the deadline of the request when the reads are slow', async () => {
    // The start took 20 s, each read takes 6 s: the 35 s deadline comes before the 25 s of polling are over.
    clock = 20_000
    m.pveFetch.mockImplementation(async (_c, _path, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      clock += 6_000
      throw new Error('PVE agent timeout')
    })
    expect(await wait(true)).toEqual({ address: null, refused: [] })
    expect(clock).toBeLessThanOrEqual(ROUTE_DEADLINE_MS)
    expect(m.pveFetch).toHaveBeenCalledTimes(2)
  })

  it('stops reading once the client left', async () => {
    const client = new AbortController()
    m.pveFetch.mockImplementation(async () => {
      if (m.pveFetch.mock.calls.length === 2) client.abort()
      throw new Error('PVE 500 QEMU guest agent is not running')
    })
    const result = await waitForDesktopAddress(conn, 'pve1', 28601, { justStarted: true, routeStart: 0, tenantId: 't1', networks, signal: client.signal })
    expect(result).toEqual({ address: null, refused: [] })
    expect(m.pveFetch).toHaveBeenCalledTimes(2)
  })

  it('reads once on a desktop that was already running', async () => {
    m.pveFetch.mockResolvedValue(agent('192.168.1.5'))
    expect(await wait(false)).toEqual({ address: null, refused: ['192.168.1.5'] })
    expect(m.pveFetch).toHaveBeenCalledTimes(1)
  })

  it('refuses at the deadline of the request, and logs it, when the addresses of the infrastructure do not come', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    hosts.mockReturnValue(new Promise(() => {}))
    clock = ROUTE_DEADLINE_MS - 50
    m.pveFetch.mockResolvedValue(agent('10.42.0.230'))
    expect(await wait(false)).toEqual({ address: null, refused: ['10.42.0.230'] })
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[vdi] infrastructure addresses unreadable'))
  }, 2_000)

  it('refuses without a log line when the client leaves while the addresses of the infrastructure are read', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const client = new AbortController()
    hosts.mockImplementation(() => { client.abort(); return new Promise(() => {}) })
    m.pveFetch.mockResolvedValue(agent('10.42.0.230'))
    const result = await waitForDesktopAddress(conn, 'pve1', 28601, { justStarted: false, routeStart: 0, tenantId: 't1', networks, signal: client.signal })
    expect(result).toEqual({ address: null, refused: ['10.42.0.230'] })
    expect(log).not.toHaveBeenCalled()
  })
})

describe('connect deadlines', () => {
  it('ends the connect request before the 40 s the portal waits for it, and keeps 25 s of polling after a start', () => {
    expect(ROUTE_DEADLINE_MS).toBe(35_000)
    expect(ROUTE_DEADLINE_MS).toBeLessThan(40_000)
    expect(ADDRESS_POLL_LIMIT_MS).toBe(25_000)
  })
})

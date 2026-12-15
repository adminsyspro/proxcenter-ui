import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ pveFetch: vi.fn<(...a: any[]) => Promise<any>>() }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: m.pveFetch }))

const { ADDRESS_POLL_LIMIT_MS, desktopAddress, ROUTE_DEADLINE_MS } = await import('./desktopAddress')

const iface = (name: string, ...ips: string[]) => ({ name, 'ip-addresses': ips.map(ip => ({ 'ip-address': ip, 'ip-address-type': ip.includes(':') ? 'ipv6' : 'ipv4' })) })
const conn = { id: 'c1' } as any

describe('desktopAddress', () => {
  beforeEach(() => { m.pveFetch.mockReset() })

  it('returns the first routable IPv4 of the guest agent answer', async () => {
    m.pveFetch.mockResolvedValue({ result: [iface('lo', '127.0.0.1'), iface('eth0', 'fe80::1', '10.0.20.31', 'fd00::1f')] })
    expect(await desktopAddress(conn, 'pve1', 28601)).toBe('10.0.20.31')
    expect(m.pveFetch).toHaveBeenCalledWith(conn, '/nodes/pve1/qemu/28601/agent/network-get-interfaces', {})
  })

  it('returns the first routable IPv6 when no IPv4 is routable', async () => {
    m.pveFetch.mockResolvedValue({ result: [iface('lo', '127.0.0.1'), iface('eth0', 'fe80::1', 'fd00::1f')] })
    expect(await desktopAddress(conn, 'pve1', 28601)).toBe('fd00::1f')
  })

  it('returns null when nothing is routable', async () => {
    m.pveFetch.mockResolvedValue({ result: [iface('lo', '127.0.0.1', 'fe80::1')] })
    expect(await desktopAddress(conn, 'pve1', 28601)).toBeNull()
  })

  it('reads an IPv4-mapped IPv6 address as the IPv4 host', async () => {
    m.pveFetch.mockResolvedValue({ result: [iface('eth0', '::ffff:10.0.0.1')] })
    expect(await desktopAddress(conn, 'pve1', 28601)).toBe('10.0.0.1')
  })

  it('drops a scoped link-local address', async () => {
    m.pveFetch.mockResolvedValue({ result: [iface('eth0', 'fe80::1%eth0')] })
    expect(await desktopAddress(conn, 'pve1', 28601)).toBeNull()
  })

  it('returns null on a PVE error', async () => {
    m.pveFetch.mockRejectedValue(new Error('PVE 500 agent not running'))
    expect(await desktopAddress(conn, 'pve1', 28601)).toBeNull()
  })
})

describe('connect deadlines', () => {
  it('ends the connect request before the 40 s the portal waits for it, and keeps 25 s of polling after a start', () => {
    expect(ROUTE_DEADLINE_MS).toBe(35_000)
    expect(ROUTE_DEADLINE_MS).toBeLessThan(40_000)
    expect(ADDRESS_POLL_LIMIT_MS).toBe(25_000)
  })
})

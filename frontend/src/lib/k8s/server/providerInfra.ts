import dns from 'node:dns/promises'
import net from 'node:net'
import os from 'node:os'

/**
 * The provider's own infrastructure, which a tenant's target must never be:
 * the networks ProxCenter itself sits on (its Docker network: orchestrator,
 * postgres, frontend) and the hosts of its Proxmox and PBS connections. The
 * SSRF guard already refuses loopback and link-local; a tenant's S3 endpoint
 * or registry may still be private (an MSP tenant's MinIO), so private ranges
 * as such stay allowed and only these are refused.
 */

type Interfaces = NodeJS.Dict<os.NetworkInterfaceInfo[]>

/** A test of an address against the networks of `interfaces` and the addresses in `hosts`. */
export function infraBlockList(interfaces: Interfaces, hosts: readonly string[]): (ip: string) => boolean {
  const list = new net.BlockList()
  for (const infos of Object.values(interfaces)) {
    for (const i of infos ?? []) {
      if (i.internal || !i.cidr) continue
      const [address, prefix] = i.cidr.split('/')
      const type = i.family === 'IPv6' ? 'ipv6' : 'ipv4'
      try {
        list.addSubnet(address, Number(prefix), type)
      } catch {
        // An interface the platform reports oddly blocks nothing more.
      }
    }
  }
  for (const h of hosts) {
    const type = net.isIP(h)
    if (type) list.addAddress(h, type === 6 ? 'ipv6' : 'ipv4')
  }
  return (ip: string) => {
    const type = net.isIP(ip)
    return type !== 0 && list.check(ip, type === 6 ? 'ipv6' : 'ipv4')
  }
}

/** host[:port] with a host of one label: a Docker service name (orchestrator, postgres), never a public endpoint. */
export function isSingleLabelHost(endpoint: string): boolean {
  if (net.isIP(endpoint) || endpoint.startsWith('[')) return false
  const host = endpoint.split(':')[0]
  return !!host && net.isIP(host) === 0 && !host.includes('.')
}

async function connectionHosts(): Promise<string[]> {
  const { prisma } = await import('@/lib/db/prisma')
  const rows = await prisma.connection.findMany({ select: { baseUrl: true } })
  const names = new Set<string>()
  for (const r of rows) {
    try {
      names.add(new URL(r.baseUrl).hostname.replace(/^\[|\]$/g, ''))
    } catch {
      // A connection without a usable URL reaches nothing.
    }
  }
  const out: string[] = []
  await Promise.all([...names].map(async name => {
    if (net.isIP(name)) {
      out.push(name)
      return
    }
    const found = await dns.lookup(name, { all: true }).catch(() => [])
    for (const a of found) out.push(a.address)
  }))
  return out
}

const CACHE_MS = 60_000
let cached: { at: number; test: (ip: string) => boolean } | null = null

/** The provider's infrastructure as a test of an address, read again at most once a minute. */
export async function providerInfraBlock(now = Date.now()): Promise<(ip: string) => boolean> {
  if (cached && now - cached.at < CACHE_MS) return cached.test
  const test = infraBlockList(os.networkInterfaces(), await connectionHosts())
  cached = { at: now, test }
  return test
}

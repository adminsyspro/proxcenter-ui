import { describe, it, expect, vi, afterEach } from 'vitest'
import * as dns from 'node:dns'
import type * as net from 'node:net'
import { isBlockedIp, normalizeIp, validateServerUrl, buildGuardedTransport, buildGuardedHttpAgent } from './ssrf'

// ESM namespaces are not configurable, so vi.spyOn(dns, 'lookup') cannot patch
// the export ssrf.ts imports. Mock the module instead and drive lookup per test.
vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns')>()
  return { ...actual, default: { ...actual }, lookup: vi.fn() }
})

// Extract the guarded lookup that buildGuardedTransport installs on the agent.
function guardedLookup(): net.LookupFunction {
  const { agent } = buildGuardedTransport({}) as { agent: { options: { lookup: net.LookupFunction } } }
  return agent.options.lookup
}

describe('normalizeIp', () => {
  it('maps IPv4-mapped IPv6 to IPv4', () => {
    expect(normalizeIp('::ffff:127.0.0.1')).toBe('127.0.0.1')
  })
  it('lowercases plain IPv6', () => {
    expect(normalizeIp('FE80::1')).toBe('fe80::1')
  })
  it('passes plain IPv4 through unchanged', () => {
    expect(normalizeIp('10.0.0.1')).toBe('10.0.0.1')
  })
})

describe('isBlockedIp', () => {
  it.each([
    '127.0.0.1',
    '127.5.5.5',
    '0.0.0.0',
    '0.1.2.3',
    '169.254.169.254',
    '169.254.1.1',
    '255.255.255.255',
    '100.64.0.1',
    '198.18.0.5',
    '192.0.2.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '::1',
    '::',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    // Additional cases from task brief
    'febf::1',       // top of fe80::/10, must be blocked
    'FE80::1',       // uppercase, must be blocked after normalization
  ])('blocks %s', (ip) => {
    expect(isBlockedIp(ip)).toBe(true)
  })

  it.each([
    '10.0.0.1',
    '172.16.0.1',
    '192.168.49.2',
    '8.8.8.8',
    '1.1.1.1',
    'fc00::1',
    '2001:4860:4860::8888',
    '::ffff:8.8.8.8',
    // Additional cases from task brief
    'fdff::1',       // top of fc00::/7 ULA, must be allowed
    'fec0::1',       // outside fe80::/10, must be allowed
  ])('allows %s', (ip) => {
    expect(isBlockedIp(ip)).toBe(false)
  })
})

describe('guarded lookup all-flag handling', () => {
  afterEach(() => vi.restoreAllMocks())

  function mockResolve(addrs: dns.LookupAddress[]) {
    vi.spyOn(dns, 'lookup').mockImplementation(((_host: string, _opts: unknown, cb: (e: unknown, a: unknown) => void) => {
      cb(null, addrs)
    }) as unknown as typeof dns.lookup)
  }

  // Regression: node calls the lookup with { all: true } under autoSelectFamily
  // (Happy Eyeballs). It then expects the FULL ARRAY back. Returning a single
  // triple made node throw ERR_INVALID_IP_ADDRESS on every hostname-addressed
  // cluster (Rancher proxy URLs etc.), reported to the UI as "unreachable".
  it('returns the full address array when called with { all: true }', async () => {
    mockResolve([
      { address: '10.17.17.1', family: 4 },
      { address: '10.17.17.2', family: 4 },
    ])
    const result = await new Promise<unknown>((resolve) => {
      guardedLookup()('rke.example', { all: true } as dns.LookupAllOptions, (err, addresses) => {
        resolve(err ?? addresses)
      })
    })
    expect(result).toEqual([
      { address: '10.17.17.1', family: 4 },
      { address: '10.17.17.2', family: 4 },
    ])
  })

  it('returns a single pinned address when all is not requested', async () => {
    mockResolve([
      { address: '10.17.17.1', family: 4 },
      { address: '10.17.17.2', family: 4 },
    ])
    const result = await new Promise<{ address: unknown; family: unknown } | Error>((resolve) => {
      guardedLookup()('rke.example', {} as dns.LookupOneOptions, (err, address, family) => {
        resolve(err ?? { address, family })
      })
    })
    expect(result).toEqual({ address: '10.17.17.1', family: 4 })
  })

  it('also refuses what the caller adds (a tenant: the provider\'s own infrastructure), by name or literal address', async () => {
    mockResolve([{ address: '172.18.0.3', family: 4 }])
    const blockAlso = (ip: string) => ip.startsWith('172.18.')
    const viaName = await new Promise<unknown>((resolve) => {
      ;((buildGuardedTransport({ blockAlso }).agent as any).options.lookup as net.LookupFunction)('orchestrator.lab', { all: true } as dns.LookupAllOptions, (err, addresses) => resolve(err ?? addresses))
    })
    expect((viaName as Error).message).toMatch(/blocked IP 172\.18\.0\.3/)
    for (const agent of [buildGuardedTransport({ blockAlso }).agent as any, buildGuardedHttpAgent({ blockAlso }) as any]) {
      const literal = await new Promise<unknown>((resolve) => agent.createConnection({ host: '172.18.0.3', port: 8080 }, (err: unknown) => resolve(err)))
      expect((literal as Error).message).toMatch(/SSRF guard/)
    }
  })

  it('rejects with all: true when any resolved IP is blocked', async () => {
    mockResolve([
      { address: '10.17.17.1', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ])
    const result = await new Promise<unknown>((resolve) => {
      guardedLookup()('evil.example', { all: true } as dns.LookupAllOptions, (err, addresses) => {
        resolve(err ?? addresses)
      })
    })
    expect(result).toBeInstanceOf(Error)
    expect((result as Error).message).toMatch(/blocked IP 127\.0\.0\.1/)
  })
})

describe('validateServerUrl', () => {
  it('accepts https with a host', () => { expect(validateServerUrl('https://k8s.example:6443').ok).toBe(true) })
  it('rejects http', () => { expect(validateServerUrl('http://k8s.example').ok).toBe(false) })
  it('rejects no host', () => { expect(validateServerUrl('https://').ok).toBe(false) })
  it('rejects garbage', () => { expect(validateServerUrl('not a url').ok).toBe(false) })
})

describe('an IPv4 address written inside an IPv6 one', () => {
  // `new URL('https://[::ffff:127.0.0.1]')` gives the host back as ::ffff:7f00:1.
  it('is read as the IPv4 address it is, whatever its spelling', () => {
    expect(normalizeIp('::ffff:7f00:1')).toBe('127.0.0.1')
    expect(normalizeIp('::FFFF:7F00:0001')).toBe('127.0.0.1')
    expect(normalizeIp('0:0:0:0:0:ffff:7f00:1')).toBe('127.0.0.1')
    expect(normalizeIp('::ffff:a9fe:a9fe')).toBe('169.254.169.254')
    expect(normalizeIp('::ffff:10.0.0.1')).toBe('10.0.0.1')
  })

  it.each([
    '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:1', '::ffff:a9fe:a9fe', '::ffff:0:1', '::ffff:e000:1',
    // IPv4-compatible (::a.b.c.d) and NAT64 (64:ff9b::/96) carry an IPv4 address too.
    '::7f00:1', '::127.0.0.1', '64:ff9b::7f00:1', '64:ff9b::a9fe:a9fe',
  ])('refuses %s, as it refuses the IPv4 address inside', ip => {
    expect(isBlockedIp(ip)).toBe(true)
  })

  it.each(['::ffff:a00:1', '::ffff:c0a8:101', '::ffff:808:808', '64:ff9b::808:808', 'fd00::1', '2001:db8::1'])('still allows %s', ip => {
    expect(isBlockedIp(ip)).toBe(false)
  })
})

describe('a transport pinned to its cluster', () => {
  // The API server of an imported cluster is its owner's: a redirect it answers
  // is followed by the client library, through this same agent.
  const dial = (agent: any, options: object) => new Promise<Error | null>(resolve => {
    let done = false
    const socket = agent.createConnection(options, (err: Error | null) => { done = true; resolve(err) })
    // Refused before any socket: nothing to wait for. Allowed: a socket was made, that is enough.
    if (!done) { socket?.destroy?.(); resolve(null) }
  })

  it('refuses to dial another host or another port than its server', async () => {
    const { agent } = buildGuardedTransport({ insecure: true, pin: { host: '10.20.30.40', port: 6443 } })
    for (const options of [
      { host: '10.0.0.7', port: 6443 }, { host: '10.20.30.40', port: 2379 }, { host: 'internal.example', port: 443 }, { hostname: '10.0.0.7', port: 8008 },
    ]) {
      const err = await dial(agent, options)
      expect(err?.message, JSON.stringify(options)).toMatch(/refusing to dial/)
    }
  })

  it('dials its own server, a name compared without its case', async () => {
    const byIp = buildGuardedTransport({ insecure: true, pin: { host: '10.20.30.40', port: 6443 } })
    expect(await dial(byIp.agent, { host: '10.20.30.40', port: 6443 })).toBeNull()
    expect(await dial(byIp.agent, { host: '10.20.30.40', port: '6443' })).toBeNull()
    const byName = buildGuardedTransport({ insecure: true, pin: { host: 'Kube.Example.com', port: 443 } })
    expect(await dial(byName.agent, { host: 'kube.example.COM', port: 443 })).toBeNull()
  })
})

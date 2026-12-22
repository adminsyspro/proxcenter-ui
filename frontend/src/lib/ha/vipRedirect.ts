// The redirect of a node address to the VIP of an HA install: whether it
// applies to a host, and where it sends the browser. Shared by the proxy and
// the key recovery route (roadmap#311). Every value comes from the container
// env and is parsed ONCE at load.

const HA_ENABLED = process.env.HA_ENABLED === 'true'
const VIP = process.env.VIP || ''
const HA_REDIRECT_DISABLED = process.env.HA_REDIRECT_DISABLED === 'true'

// Hosts that must never be VIP-redirected: loopback, the preserved external
// URL's host (FQDN / reverse-proxy / OIDC installs keep their URL after
// conversion), plus any explicit override.
const REDIRECT_EXEMPT_HOSTS = buildRedirectExemptHosts()

// Where the VIP redirect actually sends the browser. The HOST stays the VIP —
// that is the entire point of this redirect, which exists for IP-only installs
// — but the scheme and the port have to follow what is being served, and
// hard-coding http://VIP:3000 stopped being harmless the day this appliance
// grew its own HTTPS listener:
//
//   - the session silently falls out of TLS;
//   - with the HTTP-to-HTTPS redirect on, it bounces straight back, two extra
//     round trips on every hit that lands on a node's own address;
//   - with HSTS on, the browser rewrites http://VIP:3000 to https://VIP:3000,
//     where nothing listens — HTTPS is on TLS_PORT, not 3000 — and the UI is
//     unreachable for every browser that has ever seen the header.
//
// APP_URL is the source, the same one src/lib/tls/policy.ts reads for the
// public HTTPS port, so the two stay consistent by construction. Anything else
// — no APP_URL, an unparseable one, a plain-http one — keeps today's exact
// target, so a non-TLS HA install behaves as it always has.
const HA_REDIRECT_TARGET = buildHaRedirectTarget()

function buildHaRedirectTarget(): { origin: string; port: number } {
  const legacy = { origin: `http://${VIP}:3000`, port: 3000 }

  try {
    const appUrl = new URL(process.env.APP_URL || '')

    if (appUrl.protocol !== 'https:') return legacy

    // Omit the port when it is the default for the scheme, so the target reads
    // as https://VIP rather than https://VIP:443.
    const port = appUrl.port && appUrl.port !== '443' ? `:${appUrl.port}` : ''

    return { origin: `https://${VIP}${port}`, port: Number(appUrl.port || 443) }
  } catch {
    return legacy
  }
}

function buildRedirectExemptHosts(): Set<string> {
  const hosts = new Set(['localhost', '127.0.0.1'])

  const nextAuthUrl = process.env.NEXTAUTH_URL || ''
  if (nextAuthUrl) {
    try {
      hosts.add(new URL(nextAuthUrl).hostname.toLowerCase())
    } catch {
      // Unparseable NEXTAUTH_URL: nothing extra to exempt; the VIP
      // redirect still behaves like a fresh IP-only install.
    }
  }

  for (const entry of (process.env.HA_REDIRECT_EXEMPT_HOSTS || '').split(',')) {
    const host = entry.trim().toLowerCase()
    if (host) hosts.add(host)
  }

  return hosts
}

/** The origin a redirected request goes to: the VIP, on the scheme and port served. */
export const vipRedirectOrigin = (): string => HA_REDIRECT_TARGET.origin

/**
 * Whether a request on this Host header goes to the VIP. Loop guard: the VIP
 * host itself and every exempt host pass through, so a redirected request
 * can never be redirected again (Ch2 regression I1).
 */
export function vipRedirectApplies(rawHost: string): boolean {
  if (!HA_ENABLED || HA_REDIRECT_DISABLED || !VIP) return false
  const host = rawHost.replace(/:\d+$/, '').toLowerCase()
  return host !== VIP && !REDIRECT_EXEMPT_HOSTS.has(host)
}

/** Where to check that something answers on the VIP: its address and the port the redirect uses. */
export function vipTarget(): { host: string; port: number } | null {
  return VIP ? { host: VIP, port: HA_REDIRECT_TARGET.port } : null
}

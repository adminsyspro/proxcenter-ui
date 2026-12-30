// Where a write comes from. The session cookie is SameSite=Lax: a browser
// still sends it with a POST made by a page of another origin of the same
// site (a sibling sub-domain, another port of the host), and that page needs
// no answer to have written. So every state-changing request says where it
// comes from, and only ProxCenter's own pages may write.
//
// The browser's own word comes first, and alone decides when it is there:
// Sec-Fetch-Site, which a page cannot set. Browsers send it to HTTPS and to
// localhost only, so a plain-HTTP install falls back on Origin, sent with
// every write, compared with the host the request reached and with
// ProxCenter's public URL. A caller that sends neither is not a browser
// (curl, an API client, ProxCenter's own server-side calls) and holds no
// cookie a page could ride on.
//
// Pure, without Prisma: the proxy reads it. The WebSocket guard of
// ws-proxy.mts mirrors originIsOwn (outside the Next bundle); the
// test of that file runs both against the same cases.

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/** Why a write is refused: the browser said it came from elsewhere, or its Origin is not ProxCenter's. */
export type OriginRefusal = 'cross_site' | 'foreign_origin'

export interface WriteOriginInput {
  method: string
  secFetchSite: string | null | undefined
  origin: string | null | undefined
  host: string | null | undefined
  /** X-Forwarded-Host, one host or a comma-separated list. */
  forwardedHost: string | null | undefined
  /** Origins that are ProxCenter's own whatever the request says (see trustedOriginsFromEnv). */
  trustedOrigins: ReadonlySet<string>
}

/** scheme://host[:port] of an http(s) URL, lower-cased, or null. */
function originOf(value: string | null | undefined): string | null {
  if (!value) return null
  try {
    const url = new URL(value.trim())

    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null
  } catch {
    return null
  }
}

/** The host and the port, when it names one, of a Host header (IPv6 in brackets). */
function parseHost(value: string): { hostname: string; port: string | null } | null {
  const m = /^(\[[0-9a-f:.]+\]|[^\s:/[\]@]+)(?::(\d{1,5}))?$/i.exec(value.trim())

  return m ? { hostname: m[1].toLowerCase(), port: m[2] ?? null } : null
}

/** How a Host without a port is read. */
export interface OriginMatchOptions {
  /**
   * A Host without a port matches any port of that name. Off for writes: such
   * a Host is the default port of the scheme, so another application on
   * another port of the same host is another origin (the cookie is not kept
   * apart by port, the origin is). A reverse proxy that drops a published
   * port from Host (nginx's `Host $host`) is covered by the public URL, in
   * the trusted origins. On for the console WebSockets, which authenticate
   * by a one-time session and never by the cookie.
   */
  portlessHostAnyPort?: boolean
}

/** Whether an origin is the host a request reached, port included. */
function originMatchesHost(origin: URL, hostHeader: string, options: OriginMatchOptions): boolean {
  const host = parseHost(hostHeader)

  if (host?.hostname !== origin.hostname.toLowerCase()) return false
  if (host.port === null) return options.portlessHostAnyPort === true || origin.port === ''
  const defaultPort = origin.protocol === 'https:' ? '443' : '80'

  return Number(host.port) === Number(origin.port || defaultPort)
}

/**
 * Whether `origin` (an Origin header) is ProxCenter's own: a trusted origin,
 * the host the request reached, or the public host a reverse proxy names.
 * An opaque ("null") or unreadable origin never is.
 */
export function originIsOwn(
  origin: string,
  host: string | null | undefined,
  forwardedHost: string | null | undefined,
  trustedOrigins: ReadonlySet<string>,
  options: OriginMatchOptions = {},
): boolean {
  const normalized = originOf(origin)

  if (!normalized) return false
  if (trustedOrigins.has(normalized)) return true
  const url = new URL(normalized)
  const hosts = [host ?? '', ...(forwardedHost ?? '').split(',')]

  return hosts.some((h) => h.trim() !== '' && originMatchesHost(url, h, options))
}

/** Why this request may not write, or null when it may. */
export function writeOriginRefusal(input: WriteOriginInput): OriginRefusal | null {
  if (SAFE_METHODS.has(input.method.toUpperCase())) return null
  const site = (input.secFetchSite || '').trim().toLowerCase()

  if (site) return site === 'same-origin' || site === 'none' ? null : 'cross_site'
  const origin = input.origin || null

  if (!origin) return null

  return originIsOwn(origin, input.host, input.forwardedHost, input.trustedOrigins) ? null : 'foreign_origin'
}

// The three content types a plain HTML form can send. A route reads JSON
// whatever the header says, so a write says it sends JSON: a form cannot.
const FORM_CONTENT_TYPES = new Set(['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data'])

/** The routes that take a file in a multipart form (ISO uploads are raw chunks). */
const MULTIPART_ROUTES = new Set([
  '/api/v1/admin/config-backup/inspect',
  '/api/v1/admin/config-backup/import',
  '/api/v1/settings/branding/logo',
  '/api/v1/settings/login-background',
])

/**
 * Whether a write is refused for its Content-Type: one a form can send, on a
 * route that does not take it. Judged with or without a body, since many
 * writes need none. No Content-Type at all is fine: a form always sends one.
 */
export function formWriteRefused(method: string, pathname: string, contentType: string | null | undefined): boolean {
  if (SAFE_METHODS.has(method.toUpperCase())) return false
  const type = (contentType || '').split(/[;,]/)[0].trim().toLowerCase()

  if (!FORM_CONTENT_TYPES.has(type)) return false

  return !(type === 'multipart/form-data' && MULTIPART_ROUTES.has(pathname))
}

/**
 * The origins ProxCenter is served on whatever a request's Host says: its
 * public URL, as NEXTAUTH_URL and APP_URL give it. They cover a reverse proxy
 * that rewrites Host without naming the public one in X-Forwarded-Host, or
 * that drops a published port from it. Read only where the browser does not
 * say itself where the request comes from.
 */
export function trustedOriginsFromEnv(env: Record<string, string | undefined>): Set<string> {
  const out = new Set<string>()

  for (const value of [env.NEXTAUTH_URL, env.APP_URL]) {
    const origin = originOf(value)

    if (origin) out.add(origin)
  }

  return out
}

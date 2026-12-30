import type * as https from 'node:https'
import { registryRequest, expectOk, parseJson, nextLink, RegistryError, type RegistryResponse } from './http'

// The OCI distribution API with its token dance: a call answered 401 names in
// WWW-Authenticate where to get a token (Bearer realm, service, scope) or asks
// for Basic credentials. Anonymous first, so a public repository needs none.

export interface Challenge {
  scheme: 'bearer' | 'basic'
  realm?: string
  service?: string
  scope?: string
}

/** key="value" pairs of a challenge; a quoted value may hold commas (scope="repository:a:pull,push"). */
function challengeParams(text: string): Record<string, string> {
  const params: Record<string, string> = {}
  let i = 0
  while (i < text.length) {
    const eq = text.indexOf('=', i)
    if (eq < 0) break
    const key = text.slice(i, eq).replaceAll(',', ' ').trim().toLowerCase()
    let value: string
    if (text[eq + 1] === '"') {
      const close = text.indexOf('"', eq + 2)
      const end = close < 0 ? text.length : close
      value = text.slice(eq + 2, end)
      i = end + 1
    } else {
      const comma = text.indexOf(',', eq + 1)
      const end = comma < 0 ? text.length : comma
      value = text.slice(eq + 1, end).trim()
      i = end
    }
    if (key) params[key] = value
  }
  return params
}

export function parseChallenge(header: string | undefined): Challenge | null {
  if (!header) return null
  const text = header.trim()
  const space = text.indexOf(' ')
  const scheme = (space < 0 ? text : text.slice(0, space)).toLowerCase()
  if (scheme !== 'bearer' && scheme !== 'basic') return null
  const params = challengeParams(text.slice(scheme.length))
  return { scheme, realm: params.realm, service: params.service, scope: params.scope }
}

export function basicAuth(username?: string | null, secret?: string | null): string | null {
  if (!username && !secret) return null
  const pair = `${username ?? ''}:${secret ?? ''}`
  return `Basic ${Buffer.from(pair).toString('base64')}`
}

export class OciSession {
  private readonly tokens = new Map<string, string>()

  constructor(
    private readonly agent: https.Agent,
    private readonly base: string,
    private readonly username?: string | null,
    private readonly secret?: string | null,
  ) {}

  private async token(ch: Challenge, scope: string): Promise<string> {
    const url = new URL(ch.realm!)
    if (ch.service) url.searchParams.set('service', ch.service)
    url.searchParams.set('scope', ch.scope ?? scope)
    const auth = basicAuth(this.username, this.secret)
    const res = expectOk(await registryRequest(this.agent, url.toString(), { headers: auth ? { Authorization: auth } : {} }), 'token')
    const body = parseJson<{ token?: string; access_token?: string }>(res, 'token')
    const tok = body.token ?? body.access_token
    if (!tok) throw new RegistryError('bad_response', 'token: none issued')
    return tok
  }

  /** GET under the registry, following one authentication challenge. */
  async get(urlOrPath: string, scope: string): Promise<RegistryResponse> {
    const url = urlOrPath.startsWith('https://') ? urlOrPath : `${this.base}${urlOrPath}`
    const accept = { Accept: 'application/json' }
    const cached = this.tokens.get(scope)
    let res = await registryRequest(this.agent, url, { headers: cached ? { ...accept, Authorization: `Bearer ${cached}` } : accept })
    if (res.status !== 401) return res
    const ch = parseChallenge(res.headers['www-authenticate'])
    if (ch?.scheme === 'bearer' && ch.realm) {
      const tok = await this.token(ch, scope)
      this.tokens.set(scope, tok)
      res = await registryRequest(this.agent, url, { headers: { ...accept, Authorization: `Bearer ${tok}` } })
    } else if (ch?.scheme === 'basic') {
      const auth = basicAuth(this.username, this.secret)
      if (auth) res = await registryRequest(this.agent, url, { headers: { ...accept, Authorization: auth } })
    }
    return res
  }
}

/** Pages of a Link-paginated OCI list, up to `max` entries. */
export async function ociPages(session: OciSession, firstPath: string, scope: string, key: 'repositories' | 'tags', max: number, base: string) {
  const out: string[] = []
  let url: string | null = `${base}${firstPath}`
  while (url && out.length < max) {
    const res: RegistryResponse = expectOk(await session.get(url, scope), key)
    const page = parseJson<Record<string, string[] | null>>(res, key)[key] ?? []
    out.push(...page)
    url = page.length ? nextLink(res.headers['link'], url) : null
  }
  return { items: out.slice(0, max), truncated: out.length > max || !!url }
}

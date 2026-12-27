import * as https from 'node:https'
import * as tls from 'node:tls'
import { clusterName, openAnswer } from '@/lib/k8s/server/answerBudget'
import { buildGuardedTransport } from '../server/ssrf'

// Every call to a registry or to its listing API goes through here: HTTPS
// only, through the SSRF-guarded agent the cluster clients use (private
// networks allowed, loopback, link-local and metadata refused), a 10 s
// silence at most, 60 s in all, a 5 MB answer at most and no redirect followed.
// What the answers hold in memory is counted with those of the clusters.

export const REGISTRY_TIMEOUT_MS = 10_000
/** The whole answer, however slowly it comes. */
const DEADLINE_MS = 60_000
export const REGISTRY_MAX_BYTES = 5 * 1024 * 1024

export type RegistryErrorCode =
  | 'invalid_url'
  | 'blocked'
  | 'unreachable'
  | 'timeout'
  | 'tls'
  | 'auth_failed'
  | 'not_found'
  | 'too_large'
  | 'bad_response'

export class RegistryError extends Error {
  constructor(public code: RegistryErrorCode, message: string, public status?: number) {
    super(message)
    this.name = 'RegistryError'
  }
}

export interface TlsOptions {
  caDataPem?: string | null
  insecure?: boolean
  /** Addresses refused on top of the SSRF policy (a tenant: the provider's infrastructure). */
  blockAlso?: (ip: string) => boolean
}

export interface RegistryResponse {
  status: number
  headers: Record<string, string>
  text: string
}

export interface RegistryRequest {
  method?: 'GET' | 'POST' | 'HEAD'
  headers?: Record<string, string>
  body?: string
  /** Idle timeout of the socket; REGISTRY_TIMEOUT_MS by default. */
  timeoutMs?: number
  /** For the whole answer; DEADLINE_MS by default. */
  deadlineMs?: number
  /** Whose answers this one is counted with; the host it comes from by default. */
  countedAs?: string
}

/** One guarded agent per registry and per call chain: its custom CA is added to the public ones, since a token realm can live elsewhere. */
export function registryAgent(opts: TlsOptions): https.Agent {
  const ca = opts.caDataPem?.trim() ? `${tls.rootCertificates.join('\n')}\n${opts.caDataPem.trim()}\n` : undefined
  const { agent } = buildGuardedTransport({ caData: ca, insecure: !!opts.insecure, blockAlso: opts.blockAlso })
  return agent as https.Agent
}

export function httpsUrl(raw: string): URL {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new RegistryError('invalid_url', 'invalid url')
  }
  if (u.protocol !== 'https:') throw new RegistryError('invalid_url', 'url must be https')
  if (!u.hostname || u.username || u.password) throw new RegistryError('invalid_url', 'invalid url')
  return u
}

const TLS_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_NOT_YET_VALID',
])

function networkError(err: NodeJS.ErrnoException): RegistryError {
  const msg = err?.message ?? 'request failed'
  if (msg.startsWith('SSRF guard')) return new RegistryError('blocked', 'address not allowed')
  if (err?.code && TLS_CODES.has(err.code)) return new RegistryError('tls', `TLS: ${err.code}`)
  return new RegistryError('unreachable', err?.code ?? msg)
}

export function registryRequest(agent: https.Agent, rawUrl: string, req: RegistryRequest = {}): Promise<RegistryResponse> {
  const url = httpsUrl(rawUrl)
  const answer = openAnswer(req.countedAs ?? clusterName(url.href))
  let deadline: ReturnType<typeof setTimeout> | undefined
  return new Promise<RegistryResponse>((resolve, reject) => {
    const failed = (e: Error) => {
      answer.drop()
      reject(e instanceof RegistryError ? e : networkError(e))
    }
    const r = https.request(
      url,
      {
        method: req.method ?? 'GET',
        agent,
        headers: { 'User-Agent': 'ProxCenter', ...req.headers },
        timeout: req.timeoutMs ?? REGISTRY_TIMEOUT_MS,
      },
      res => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (c: Buffer) => {
          size += c.length
          if (size > REGISTRY_MAX_BYTES) {
            r.destroy(new RegistryError('too_large', 'answer too large'))
            return
          }
          try {
            answer.add(c)
          } catch {
            r.destroy(new RegistryError('too_large', 'too much was read at once'))
            return
          }
          chunks.push(c)
        })
        res.on('end', () => {
          answer.read()
          const headers: Record<string, string> = {}
          for (const [k, v] of Object.entries(res.headers)) {
            if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v)
          }
          resolve({ status: res.statusCode ?? 0, headers, text: Buffer.concat(chunks).toString('utf8') })
        })
        res.on('error', failed)
      },
    )
    r.on('timeout', () => r.destroy(new RegistryError('timeout', 'registry did not answer in time')))
    r.on('error', failed)
    deadline = setTimeout(() => r.destroy(new RegistryError('timeout', 'registry took too long')), req.deadlineMs ?? DEADLINE_MS)
    if (req.body !== undefined) r.write(req.body)
    r.end()
  }).finally(() => clearTimeout(deadline))
}

/** Status to error: 401/403 auth, 404 not found, anything else not 2xx a bad answer. */
export function expectOk(res: RegistryResponse, what: string): RegistryResponse {
  if (res.status >= 200 && res.status < 300) return res
  if (res.status === 401 || res.status === 403) throw new RegistryError('auth_failed', `${what}: access denied`, res.status)
  if (res.status === 404) throw new RegistryError('not_found', `${what}: not found`, 404)
  throw new RegistryError('bad_response', `${what}: HTTP ${res.status}`, res.status)
}

export function parseJson<T = any>(res: RegistryResponse, what: string): T {
  try {
    return JSON.parse(res.text) as T
  } catch {
    throw new RegistryError('bad_response', `${what}: not JSON`)
  }
}

/** The URL of rel="next" in a Link header, resolved against the request URL. */
export function nextLink(link: string | undefined, base: string): string | null {
  if (!link) return null
  for (const part of link.split(',')) {
    const [target, ...params] = part.split(';').map(p => p.trim())
    const isNext = params.some(p => p.toLowerCase().replaceAll('"', '') === 'rel=next')
    if (!isNext || !target.startsWith('<') || !target.endsWith('>')) continue
    try {
      return new URL(target.slice(1, -1), base).toString()
    } catch {
      return null
    }
  }
  return null
}

// A GET to a service inside the cluster through the API server's service
// proxy (/api/v1/namespaces/{ns}/services/{name}:{port}/proxy/{path}), with
// the cluster's guarded transport and credential: ProxCenter never opens a
// connection of its own into the cluster network. The generated client
// encodes the whole proxied path, query included, so this builds the
// request itself. Bounded in time and size.

import https from 'node:https'
import type { KubeConfig } from '@kubernetes/client-node'
import { clusterName, openAnswer } from './answerBudget'

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024
/** The whole answer, however slowly it comes. */
const DEADLINE_MS = 60_000

export class ProxyError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message)
  }
}

export interface ProxyTarget {
  namespace: string
  /** The service name. */
  service: string
  port: number | string
}

const SEGMENT_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/

/** The proxied URL, every caller-supplied part checked or encoded. */
export function proxyUrl(server: string, target: ProxyTarget, path: string, query: Record<string, string> = {}): string {
  if (!SEGMENT_RE.test(target.namespace) || !SEGMENT_RE.test(target.service)) throw new ProxyError('invalid proxy target')
  if (!/^[a-z0-9-]+$/i.test(String(target.port))) throw new ProxyError('invalid proxy port')
  if (!/^[a-zA-Z0-9/_.-]*$/.test(path) || path.includes('..')) throw new ProxyError('invalid proxy path')
  const qs = new URLSearchParams(query).toString()
  let base = server
  while (base.endsWith('/')) base = base.slice(0, -1)
  let rel = path
  while (rel.startsWith('/')) rel = rel.slice(1)
  return `${base}/api/v1/namespaces/${target.namespace}/services/${target.service}:${target.port}/proxy/${rel}${qs ? '?' + qs : ''}`
}

/** GET and parse JSON. Throws ProxyError with the HTTP status on a refusal, without one when unreachable. */
export async function proxyGetJson(
  kc: KubeConfig,
  target: ProxyTarget,
  path: string,
  query: Record<string, string> = {},
  limits: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<unknown> {
  const cluster = kc.getCurrentCluster()
  if (!cluster?.server) throw new ProxyError('no cluster server')
  const url = proxyUrl(cluster.server, target, path, query)
  const opts: https.RequestOptions = { method: 'GET', headers: { Accept: 'application/json' } }
  // Sets the guarded agent (createAgent is overridden in buildKubeClient) and the credential headers.
  await kc.applyToHTTPSOptions(opts)
  const timeoutMs = limits.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxBytes = limits.maxBytes ?? DEFAULT_MAX_BYTES
  const answer = openAnswer(clusterName(cluster.server))
  let deadline: ReturnType<typeof setTimeout> | undefined
  return new Promise((resolve, reject) => {
    const failed = (e: Error) => { answer.drop(); reject(e) }
    const req = https.request(url, opts, (res) => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (c: Buffer) => {
        size += c.length
        if (size > maxBytes) {
          req.destroy(new ProxyError('proxied answer too large'))
          return
        }
        try {
          answer.add(c)
        } catch (e) {
          req.destroy(e as Error)
          return
        }
        chunks.push(c)
      })
      res.on('end', () => {
        answer.read()
        const status = res.statusCode ?? 0
        if (status < 200 || status >= 300) { reject(new ProxyError(`proxied GET answered ${status}`, status)); return }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch {
          reject(new ProxyError('proxied answer is not JSON', 502))
        }
      })
      res.on('error', failed)
    })
    req.setTimeout(timeoutMs, () => req.destroy(new ProxyError(`proxied GET exceeded ${timeoutMs}ms`)))
    req.on('error', failed)
    deadline = setTimeout(() => req.destroy(new ProxyError(`proxied GET exceeded ${DEADLINE_MS}ms`)), DEADLINE_MS)
    req.end()
  }).finally(() => clearTimeout(deadline))
}

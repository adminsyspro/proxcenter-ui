import { promises as dns } from 'node:dns'
import * as net from 'node:net'
import { isBlockedIp, normalizeIp, validateServerUrl } from '../server/ssrf'
import type { PodTarget } from './target'
import { trimTrailingSlashes } from '../registries/imageRef'

// Where an exec stream connects. The API server's address is resolved here,
// under the same policy as every other cluster call, and the address kept is
// the one dialled: ws-proxy, a separate process without that policy, gets the
// IP itself and never resolves the name again (no DNS rebinding between the
// check and the dial). The TLS name stays the original one.

export interface PinnedEndpoint {
  ip: string
  port: number
  /** TLS server name: the credential's override, else the host of the URL (none for a literal IP). */
  servername?: string
  /** Path prefix of the API server (a Rancher-style proxy serves the API below one). */
  basePath: string
}

export type PinResult = { ok: true; value: PinnedEndpoint; error?: undefined } | { ok: false; error: 'invalid_server' | 'blocked' | 'unresolved'; value?: undefined }

export async function pinApiServer(server: string, tlsServerName?: string | null): Promise<PinResult> {
  if (!validateServerUrl(server).ok) return { ok: false, error: 'invalid_server' }
  const url = new URL(server)
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname
  const port = url.port ? Number(url.port) : 443
  const basePath = trimTrailingSlashes(url.pathname)
  let addresses: string[]
  if (net.isIP(host)) addresses = [host]
  else {
    try {
      addresses = (await dns.lookup(host, { all: true, verbatim: true })).map(a => a.address)
    } catch {
      return { ok: false, error: 'unresolved' }
    }
  }
  if (!addresses.length) return { ok: false, error: 'unresolved' }
  if (addresses.some(a => isBlockedIp(normalizeIp(a)))) return { ok: false, error: 'blocked' }
  const servername = tlsServerName || (net.isIP(host) ? undefined : host)
  return { ok: true, value: { ip: addresses[0], port, basePath, ...(servername ? { servername } : {}) } }
}

/** Path and query of a pod exec, the command passed argument by argument. */
export function execPath(basePath: string, target: PodTarget, command: string[], opts: { tty: boolean; stdin: boolean }): string {
  const q = new URLSearchParams({ container: target.container, stdout: 'true', stderr: opts.tty ? 'false' : 'true' })
  if (opts.stdin) q.set('stdin', 'true')
  if (opts.tty) q.set('tty', 'true')
  for (const arg of command) q.append('command', arg)
  return `${basePath}/api/v1/namespaces/${encodeURIComponent(target.namespace)}/pods/${encodeURIComponent(target.pod)}/exec?${q}`
}

/** The subprotocol of the exec stream: one byte of channel, then the data (0 stdin, 1 stdout, 2 stderr, 3 status, 4 resize). */
export const EXEC_PROTOCOL = 'v4.channel.k8s.io'

/**
 * ProxCenter Unified Server, started by start.js.
 *
 * Single entry point serving both Next.js HTTP and WebSocket proxy on port 3000.
 * This eliminates the need for a separate ws-proxy process on port 3001 and
 * ensures WebSocket connections work in all deployment modes:
 *   - Community (no nginx): direct access on port 3000
 *   - Enterprise (nginx): nginx proxies to port 3000
 *   - User-configured nginx: upstream points to port 3000
 */

import { randomBytes } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import type { Duplex } from 'node:stream'
import type { TLSSocket } from 'node:tls'

import { WebSocketServer } from 'ws'

import { createBrokerListener, internalApi } from './broker-listener.mts'
import { createK8sRelay, isRelayPath, statusBody } from './k8s-relay.mts'
import { RELAY_HTTP_PORT, RELAY_HTTPS_PORT, openRelay, stampForwardedFor, type Relay } from './proxy-relay.mts'

declare global {
  var __pxcInternalSecret: string | undefined
}

const require = createRequire(import.meta.url)
const dir = import.meta.dirname

// Next.js types it read-only.
Object.assign(process.env, { NODE_ENV: 'production' })
process.chdir(dir)

const PORT = Number.parseInt(process.env.PORT ?? '', 10) || 3000
const hostname = process.env.HOSTNAME || '0.0.0.0'

let keepAliveTimeout: number | undefined = Number.parseInt(process.env.KEEP_ALIVE_TIMEOUT ?? '', 10)
if (
  Number.isNaN(keepAliveTimeout) ||
  !Number.isFinite(keepAliveTimeout) ||
  keepAliveTimeout < 0
) {
  keepAliveTimeout = undefined
}

// VDI broker (roadmap#285): with a broker port, the listener below vouches for
// each verified request with this per-boot secret, and src/proxy.ts refuses
// /api/broker/ without it. It must exist before Next handles anything.
const BROKER_PORT = Number.parseInt(process.env.VDI_BROKER_PORT ?? '', 10) || 0
if (BROKER_PORT) process.env.VDI_BROKER_INTERNAL_TOKEN ||= randomBytes(32).toString('base64url')

// Load Next.js config from standalone build
const { config: nextConfig } = require('./.next/required-server-files.json') as { config: unknown }
process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig)

// Next reads the two variables above as it loads: hence no import statement.
require('next')
const { getRequestHandlers } = require('next/dist/server/lib/start-server') as typeof import('next/dist/server/lib/start-server.js')

// The secret ws-proxy, the kubectl relay and the Next routes share for the
// /api/internal/* calls they make to one another on localhost: drawn at each
// start, kept in this process, never written (lib/internal-auth.ts). Set
// before ws-proxy is loaded, which reads it once.
const internalSecret = randomBytes(32).toString('hex')
globalThis.__pxcInternalSecret = internalSecret
const { handleWsConnection, refuseForeignWsOrigin, WS_MAX_PAYLOAD_BYTES } = await import('./ws-proxy.mts')

// On an HA node HAProxy publishes 80 and 443 and hands their connections to
// the loopback listeners of proxy-relay.mts, with the address of the client.
const HA_NODE = process.env.HA_ENABLED === 'true'

/** What the app drives the HTTPS listener through (src/types/tls.d.ts). */
type TlsControl = NonNullable<typeof globalThis.__proxcenterTls>

async function main() {
  // Get Next.js request & upgrade handlers
  const initResult = await getRequestHandlers({
    dir,
    port: PORT,
    isDev: false,
    onDevServerCleanup: undefined,
    hostname,
    minimalMode: false,
    keepAliveTimeout,
    quiet: true,
  })

  const nextRequestHandler = initResult.requestHandler

  // ── TLS ────────────────────────────────────────────────────────────
  // Policy applied on every plain-HTTP request. Replaced at runtime by
  // instrumentation-node.ts once the settings are read from the database.
  let httpPolicy: Parameters<TlsControl['setHttpPolicy']>[0] = { redirect: false, httpsPublicPort: 443, hstsHeader: null }
  let httpsServer: https.Server | null = null
  let httpsPort: number | null = null
  let httpsMinVersion: 'TLSv1.2' | 'TLSv1.3' | null = null
  let loadedFingerprint: string | null = null
  let loadedServedFingerprint: string | null = null
  let httpRelay: Relay | null = null
  let httpsRelay: Relay | null = null

  // The CA must reach this path in clear HTTP to validate an HTTP-01
  // challenge, so it is exempt from the redirect. The whole /api/health
  // subtree is exempt too: docker-compose.ha.yml health-checks
  // /api/health/live in plain HTTP against 127.0.0.1, and a 308 there with a
  // self-signed cert flaps the container.
  //
  // /api/internal is exempt for the same reason, one layer in: ws-proxy.mts
  // builds INTERNAL_API_URL as http://localhost:${PORT} and POSTs to
  // /api/internal/shell/consume, /api/internal/console/consume and
  // /api/internal/spice/consume to set up every shell, VNC and SPICE session.
  // A 308 sends those to the PUBLIC HTTPS port, which inside the container is
  // generally not even listening — and where it is, the certificate does not
  // answer to "localhost". Redirecting them turns the consoles off the moment
  // an operator ticks "redirect HTTP to HTTPS".
  const ACME_PREFIX = '/.well-known/acme-challenge/'
  const HEALTH_PREFIX = '/api/health'
  const INTERNAL_PREFIX = '/api/internal'

  // Strips the port from a Host header while keeping IPv6 brackets, and
  // returns null instead of a broken host for anything it cannot parse.
  // Mirrors the tested `redirectHost` in src/lib/tls/policy.ts, which is the
  // source of truth for this rule; this file runs outside the Next bundle
  // and the image does not carry that module, so keep the two in sync by
  // hand.
  function redirectHost(hostHeader: string | undefined): string | null {
    const host = String(hostHeader || '').trim()

    if (!host) return null

    if (host.startsWith('[')) {
      const end = host.indexOf(']')

      return end === -1 ? null : host.slice(0, end + 1)
    }

    return host.split(':')[0] || null
  }

  // A reverse proxy that already terminated TLS relays plain HTTP here with
  // X-Forwarded-Proto: https. Redirecting that request would bounce the
  // browser back to the proxy forever. Mirrors the tested `forwardedFromHttps`
  // in src/lib/tls/policy.ts; keep the two in sync by hand.
  function forwardedFromHttps(forwardedProto: string | string[] | undefined, forwardedSsl: string | string[] | undefined): boolean {
    const proto = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto

    if (proto) {
      const first = String(proto).split(',')[0]?.trim().toLowerCase()

      if (first === 'https') return true
      if (first === 'http') return false
    }

    const ssl = Array.isArray(forwardedSsl) ? forwardedSsl[0] : forwardedSsl

    return String(ssl ?? '').trim().toLowerCase() === 'on'
  }

  // An open console (an upgraded WebSocket) or an SSE stream such as
  // /api/v1/inventory/stream never lets a server's close() callback fire on
  // its own, so close() alone can hang forever. Give idle connections a
  // moment to end cleanly, then force the rest shut so a TLS toggle, a port
  // change, or shutdown always completes. 3s is long enough for
  // closeIdleConnections() to take effect and short enough that toggling TLS
  // in the settings UI still feels responsive.
  const CLOSE_GRACE_MS = 3000

  // relay: the proxy-relay.mts listener in front of srv, if any. srv does not
  // count the connections it got from there, so both have to be over.
  function closeServerBounded(srv: http.Server | https.Server, relay: Relay | null): Promise<void> {
    return new Promise((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve()
      }

      const relayClosed = relay ? relay.close() : Promise.resolve()

      srv.closeIdleConnections()
      srv.close(() => void relayClosed.then(finish))

      setTimeout(() => {
        srv.closeAllConnections()
        finish()
      }, CLOSE_GRACE_MS).unref()
    })
  }

  // The kubectl relay (/k8s-relay/<clusterId>/…): see k8s-relay.mts. Served
  // over HTTPS only, here or behind a reverse proxy that terminated it:
  // kubectl would otherwise send its token in clear (and recent versions
  // refuse to).
  const k8sRelay = createK8sRelay({
    internalApiUrl: `http://localhost:${PORT}`,
    internalHeaders: {
      'X-Internal-Caller': 'proxcenter-ws-proxy',
      'X-Internal-Secret': internalSecret,
    },
    orchestratorUrl: process.env.ORCHESTRATOR_URL || '',
    apiKey: process.env.ORCHESTRATOR_API_KEY || '',
    // Set by instrumentation-node.ts, which reads the security policy.
    trustedProxies: () => globalThis.__proxcenterTrustedProxies?.(),
  })
  // Called by the app when a tenant is disabled or a user leaves one.
  globalThis.__proxcenterForgetK8sRelay = k8sRelay.forget
  const RELAY_HTTPS_ONLY = 'the ProxCenter kubectl relay is served over HTTPS only'

  const makeRequestListener = (secure: boolean) => async (req: http.IncomingMessage, res: http.ServerResponse) => {
    try {
      stampForwardedFor(req)

      const pathname = (req.url || '/').split('?')[0]

      if (isRelayPath(pathname)) {
        if (!secure && !forwardedFromHttps(req.headers['x-forwarded-proto'], req.headers['x-forwarded-ssl'])) {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(statusBody(403, 'Forbidden', RELAY_HTTPS_ONLY))
          return
        }
        await k8sRelay.handleRequest(req, res)
        return
      }

      const isExempt =
        pathname.startsWith(ACME_PREFIX) ||
        pathname === HEALTH_PREFIX ||
        pathname.startsWith(`${HEALTH_PREFIX}/`) ||
        pathname === INTERNAL_PREFIX ||
        pathname.startsWith(`${INTERNAL_PREFIX}/`)

      const viaHttpsProxy = forwardedFromHttps(req.headers['x-forwarded-proto'], req.headers['x-forwarded-ssl'])

      if (!secure && httpPolicy.redirect && !isExempt && !viaHttpsProxy) {
        const host = redirectHost(req.headers.host)

        if (host) {
          const suffix = httpPolicy.httpsPublicPort === 443 ? '' : `:${httpPolicy.httpsPublicPort}`

          res.writeHead(308, { Location: `https://${host}${suffix}${req.url || '/'}` })
          res.end()

          return
        }
        // No usable Host header: fall through and serve the request over
        // plain HTTP rather than emit a broken redirect target.
      }

      if (secure && httpPolicy.hstsHeader) {
        res.setHeader('Strict-Transport-Security', httpPolicy.hstsHeader)
      }

      await nextRequestHandler(req, res)
    } catch (err) {
      console.error('[start] HTTP request error:', err)
      res.statusCode = 500
      res.end('Internal Server Error')
    }
  }

  // Create a single HTTP server
  const server = http.createServer(makeRequestListener(false))

  if (keepAliveTimeout) {
    server.keepAliveTimeout = keepAliveTimeout
  }

  // WebSocket server (noServer mode — we handle upgrade routing ourselves).
  // maxPayload bounds what a browser may send per frame; see ws-proxy.mts.
  const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD_BYTES })

  wss.on('connection', (clientWs, req) => {
    handleWsConnection(clientWs, req)
  })

  // Route upgrade requests
  const routeUpgrade = (req: http.IncomingMessage, stream: Duplex, head: Buffer) => {
    // The socket itself, a TLSSocket on the HTTPS listener (`encrypted` is undefined on the other).
    const socket = stream as TLSSocket
    stampForwardedFor(req)

    const pathname = req.url?.split('?')[0] || ''

    // kubectl exec, attach and port-forward through the relay (WebSocket or SPDY).
    if (isRelayPath(pathname)) {
      if (!socket.encrypted && !forwardedFromHttps(req.headers['x-forwarded-proto'], req.headers['x-forwarded-ssl'])) {
        const body = statusBody(403, 'Forbidden', RELAY_HTTPS_ONLY)
        socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`)
        socket.setTimeout(5000, () => socket.destroy())
        return
      }
      k8sRelay.handleUpgrade(req, socket, head).catch(() => socket.destroy())
      return
    }

    // Route WebSocket paths to our ws-proxy: the consoles, opened by
    // ProxCenter's own pages only (a page of another origin is answered 403).
    if (
      pathname.startsWith('/ws/') ||
      pathname.startsWith('/api/internal/ws/')
    ) {
      if (refuseForeignWsOrigin(req, socket)) return
      wss.handleUpgrade(req, socket, head, (clientWs) => {
        wss.emit('connection', clientWs, req)
      })
      return
    }

    // Nothing else is served over an upgrade: Next only has its dev HMR
    // there, and in production leaves the socket open for another handler.
    socket.destroy()
  }

  server.on('upgrade', routeUpgrade)

  const tlsControl: TlsControl = {
    async start({ port, certPem, chainPem, keyPem, minVersion, fingerprint, servedFingerprint }) {
      if (httpsServer) await tlsControl.stop()

      const nextServer = https.createServer(
        { cert: chainPem ? `${certPem}\n${chainPem}` : certPem, key: keyPem, minVersion },
        makeRequestListener(true),
      )
      nextServer.on('upgrade', routeUpgrade)

      if (keepAliveTimeout) {
        nextServer.keepAliveTimeout = keepAliveTimeout
      }

      try {
        // Settle exactly once from whichever of 'listening' or 'error' fires
        // first. Task 7 awaits start() from a settings-save request; an
        // unsettled promise there means that request hangs until nginx cuts
        // it at 60s, with the UI believing HTTPS came up.
        await new Promise<void>((resolve, reject) => {
          nextServer.once('error', reject)
          nextServer.listen(port, hostname, () => {
            nextServer.removeListener('error', reject)
            resolve()
          })
        })
      } catch (err) {
        // A bound port or a bad certificate must never leave anything
        // thinking HTTPS is serving.
        nextServer.removeAllListeners('error')
        nextServer.on('error', () => {})
        try {
          nextServer.close()
        } catch {
          // Nothing to release if the handle never bound.
        }
        console.error('[start] HTTPS listener failed to start:', err)
        throw err
      }

      // Past this point the listener is up; an error here (e.g. a reset
      // connection) must not take the process down — the plain-HTTP
      // listener stays the operator's way back in to fix the setting.
      nextServer.on('error', (err) => console.error('[start] HTTPS listener error:', err))

      httpsServer = nextServer
      httpsMinVersion = minVersion
      httpsPort = port
      loadedFingerprint = fingerprint
      loadedServedFingerprint = servedFingerprint ?? null
      if (HA_NODE) httpsRelay = await openRelay(RELAY_HTTPS_PORT, () => nextServer)
      console.log(`[start] HTTPS listening on ${hostname}:${port} (${fingerprint.slice(0, 17)}…)`)
    },

    // setSecureContext swaps the certificate for NEW connections only, so a
    // renewal never drops an open console or an in-flight request. It
    // replaces the WHOLE secure context, so minVersion must be re-supplied
    // every time or a renewal silently drops the server back to the Node
    // default (TLSv1.2) even when it was created pinned to TLSv1.3.
    //
    // A CHANGE of minVersion does not come through here: the caller stops and
    // restarts the listener for that, so the protocol floor is set where it
    // is unambiguous, on a freshly created server.
    reload({ certPem, chainPem, keyPem, fingerprint, servedFingerprint }) {
      if (!httpsServer) return
      httpsServer.setSecureContext({
        cert: chainPem ? `${certPem}\n${chainPem}` : certPem,
        key: keyPem,
        minVersion: httpsMinVersion ?? undefined,
      })
      loadedFingerprint = fingerprint
      loadedServedFingerprint = servedFingerprint ?? null
      console.log(`[start] HTTPS certificate reloaded (${fingerprint.slice(0, 17)}…)`)
    },

    async stop() {
      if (!httpsServer) return

      const closing = httpsServer
      const closingRelay = httpsRelay

      httpsServer = null
      httpsRelay = null
      httpsPort = null
      httpsMinVersion = null
      loadedFingerprint = null
      loadedServedFingerprint = null

      await closeServerBounded(closing, closingRelay)
    },

    setHttpPolicy(policy) {
      httpPolicy = policy
    },

    state() {
      return {
        listening: httpsServer?.listening === true,
        port: httpsPort,
        fingerprint: loadedFingerprint,
        servedFingerprint: loadedServedFingerprint,
        minVersion: httpsMinVersion,
      }
    },
  }
  globalThis.__proxcenterTls = tlsControl

  // Start listening
  server.listen(PORT, hostname, async () => {
    printBanner()
    // A TLS_PORT set to the same port wins: HAProxy then uses the regular ports.
    if (HA_NODE && Number(process.env.TLS_PORT) !== RELAY_HTTP_PORT) {
      httpRelay = await openRelay(RELAY_HTTP_PORT, () => server)
    }
  })

  // VDI broker listener: its own HTTPS port, verified requests go straight to
  // the Next handler. A failure here must not take the main server down.
  let brokerListener: ReturnType<typeof createBrokerListener> | null = null
  if (BROKER_PORT) {
    brokerListener = createBrokerListener({
      port: BROKER_PORT,
      getConfig: internalApi(PORT, internalSecret).getConfig,
      dispatch: (req, res) => nextRequestHandler(req, res),
    })
    brokerListener.start().catch(err => console.error('[start] broker listener failed to start:', err))
  }

  // Graceful shutdown
  const shutdown = async (signal: NodeJS.Signals) => {
    console.log(`\n[start] ${signal} received, shutting down...`)

    // Force exit after 10s, whatever happens below. Armed first so a throw in
    // the drain can never leave the process hanging on its signal.
    setTimeout(() => process.exit(1), 10000).unref()

    // BOTH listeners, and wait for both. Firing the HTTPS close and letting
    // the HTTP one decide when to exit cut live HTTPS requests short: on an
    // HTTPS deployment the plain-HTTP server is typically idle, so it closed
    // immediately and called process.exit(0) while uploads and mutations were
    // still running on the other socket. closeServerBounded caps each side at
    // CLOSE_GRACE_MS, so an open console still cannot hold the process.
    try {
      await Promise.all([
        closeServerBounded(server, httpRelay),
        ...(httpsServer ? [closeServerBounded(httpsServer, httpsRelay)] : []),
        ...(brokerListener ? [brokerListener.stop()] : []),
      ])
      console.log('[start] Server closed')
    } catch (err) {
      console.error('[start] error while draining listeners:', err)
    }

    process.exit(0)
  }

  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
}

function printBanner() {
  let appVersion = 'latest'
  try { appVersion = (require('./package.json') as { version: string }).version } catch {}

  const gitSha = process.env.GIT_SHA
  if (gitSha) appVersion += `-${gitSha.substring(0, 7)}`

  const edition = process.env.ORCHESTRATOR_URL ? 'Enterprise' : 'Community'

  // Derive a label from DATABASE_URL so the banner reflects what the app
  // actually talks to (postgres:// since the SQLite cutover, but the
  // helper degrades gracefully if someone overrides the connection
  // string).
  const dbUrl = process.env.DATABASE_URL || ''
  const dbLabel = /^postgres(ql)?:\/\//i.test(dbUrl) ? 'Postgres'
    : /^file:/i.test(dbUrl) ? 'SQLite'
    : dbUrl ? 'Custom'
    : 'Unset'

  const c = {
    orange: '\x1b[38;5;208m',
    green: '\x1b[32m',
    dim: '\x1b[90m',
    bold: '\x1b[1m',
    reset: '\x1b[0m',
    white: '\x1b[37m',
  }

  console.log(`
${c.orange}${c.bold} ██████╗ ██╗  ██╗ ██████╗
 ██╔══██╗╚██╗██╔╝██╔════╝
 ██████╔╝ ╚███╔╝ ██║
 ██╔═══╝  ██╔██╗ ██║
 ██║     ██╔╝ ██╗╚██████╗
 ╚═╝     ╚═╝  ╚═╝ ╚═════╝${c.reset}
 ${c.bold}ProxCenter${c.reset} ${c.dim}v${appVersion}${c.reset} ${c.dim}—${c.reset} ${c.white}${edition} Edition${c.reset}

 ${c.dim}Unified server on port ${PORT}${c.reset}
 ${c.dim}├─${c.reset} HTTP + WebSocket  ${c.white}http://${hostname}:${PORT}${c.reset}  ${c.green}✓${c.reset}
 ${c.dim}└─${c.reset} Database          ${c.white}${dbLabel.padEnd(11)}${c.reset}        ${c.green}✓${c.reset}

 ${c.dim}WebSocket routes${c.reset}
 ${c.dim}├─${c.reset} /api/internal/ws/shell           ${c.dim}Node/VM/CT shell${c.reset}
 ${c.dim}├─${c.reset} /api/internal/ws/console/{id}    ${c.dim}VM/CT console${c.reset}
 ${c.dim}├─${c.reset} /api/internal/ws/spice/{id}      ${c.dim}VM SPICE console${c.reset}
 ${c.dim}├─${c.reset} /ws/shell                        ${c.dim}(alias)${c.reset}
 ${c.dim}└─${c.reset} /ws/console/{id}                 ${c.dim}(alias)${c.reset}
`)
}

main().catch((err) => {
  console.error('[start] Fatal error:', err)
  process.exit(1)
})

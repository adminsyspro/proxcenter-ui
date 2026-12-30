// The loopback listeners the HAProxy of an HA node hands the published ports
// (80, 443) to. HAProxy forwards bytes, so on the regular ports every client
// would look like 127.0.0.1; here each connection starts with a PROXY
// protocol v2 header that carries the address of the client. Once it is
// read, the connection goes on to the regular HTTP or HTTPS server.
//
// Twin of haproxyRelayPorts and relayCheckAnswer in the orchestrator
// (internal/ha/templates_hardened.go): the ports and the answer to the health
// check must stay the same on both sides. An orchestrator or a frontend of
// another version only makes HAProxy fall back to the regular port.

import type http from 'node:http'
import net from 'node:net'

export const RELAY_HTTP_PORT = 13000
export const RELAY_HTTPS_PORT = 18443
/** What HAProxy's health check expects: nothing else that would hold the port answers this. */
export const CHECK_ANSWER = 'proxcenter-relay\n'

const SIGNATURE = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a])
const FIXED_LENGTH = 16
/** Addresses and TLVs of one header, at most. */
const MAX_VARIABLE_LENGTH = 2048
const HEADER_TIMEOUT_MS = 5000

const PEER = Symbol('proxcenter.relayPeer')

/** A connection the relay accepted carries the client's address; _parent is how a TLSSocket of https.Server holds the connection it was given. */
type RelayedSocket = net.Socket & { [PEER]?: string; _parent?: RelayedSocket | null }

export interface Relay { port: number; close(): Promise<void> }

function ipv6Of(bytes: Buffer): string {
  // ::ffff:a.b.c.d, which HAProxy sends for an IPv4 client of a dual-stack bind.
  if (bytes.subarray(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return Array.from(bytes.subarray(12, 16)).join('.')
  }
  const groups: string[] = []
  for (let i = 0; i < 16; i += 2) groups.push(bytes.readUInt16BE(i).toString(16))
  // URL writes the compressed form.
  return new URL(`http://[${groups.join(':')}]`).hostname.slice(1, -1)
}

/** The length of what follows the fixed part, or -1 when it is no PROXY v2 header this relay takes. */
function variableLength(fixed: Buffer): number {
  if (!fixed.subarray(0, 12).equals(SIGNATURE) || fixed[12] >> 4 !== 2) return -1
  const length = fixed.readUInt16BE(14)
  return length > MAX_VARIABLE_LENGTH ? -1 : length
}

/**
 * What a whole header says: { check: true } (LOCAL, HAProxy's own health
 * check), { peer } (the client's address), or null when it is neither.
 */
function headerOf(fixed: Buffer, variable: Buffer): { check?: true; peer?: string } | null {
  const command = fixed[12] & 0x0f
  if (command === 0) return { check: true }
  if (command !== 1) return null
  if (fixed[13] === 0x11 && variable.length >= 12) return { peer: Array.from(variable.subarray(0, 4)).join('.') }
  if (fixed[13] === 0x21 && variable.length >= 36) return { peer: ipv6Of(variable.subarray(0, 16)) }
  return null
}

/** Reads the header of a new connection, then gives the connection to `target()`. */
function accept(sock: RelayedSocket, target: () => net.Server | null) {
  let fixed: Buffer | null = null
  let length = 0
  const drop = () => sock.destroy()
  sock.on('error', drop)
  sock.setTimeout(HEADER_TIMEOUT_MS, drop)

  const onReadable = () => {
    if (!fixed) {
      fixed = sock.read(FIXED_LENGTH) as Buffer | null
      if (!fixed) return
      length = fixed.length === FIXED_LENGTH ? variableLength(fixed) : -1
      if (length < 0) { drop(); return }
    }
    const variable: Buffer | null = length > 0 ? sock.read(length) : Buffer.alloc(0)
    if (!variable) return
    const header = variable.length === length ? headerOf(fixed, variable) : null
    if (!header) { drop(); return }
    const server = target()
    if (!server?.listening) { drop(); return }
    if (header.check) { sock.end(CHECK_ANSWER); return }

    sock.off('readable', onReadable)
    sock.off('error', drop)
    sock.off('timeout', drop)
    sock.setTimeout(0)
    sock[PEER] = header.peer
    server.emit('connection', sock)
  }
  sock.on('readable', onReadable)
}

/**
 * Opens a relay on 127.0.0.1:port in front of the server `target()` returns.
 * Never throws: without it HAProxy uses the regular port, where ProxCenter
 * works and only the client address is lost.
 * close() resolves once the connections it accepted are over: the server they
 * were given to does not count them as its own.
 */
export function openRelay(port: number, target: () => net.Server | null, log: Pick<Console, 'error'> = console): Promise<Relay | null> {
  return new Promise((resolve) => {
    // noDelay as http.Server does for its own connections: the consoles send small frames.
    const listener = net.createServer({ noDelay: true }, (sock) => accept(sock, target))
    listener.on('error', (err) => {
      log.error(`[start] relay listener 127.0.0.1:${port} for HAProxy: ${err.message}`)
      resolve(null)
    })
    listener.listen(port, '127.0.0.1', () => {
      resolve({ port: (listener.address() as net.AddressInfo).port, close: () => new Promise((done) => { listener.close(() => done()) }) })
    })
  })
}

/** The client address HAProxy announced for this socket (the one under the TLS, for HTTPS), or null. */
export function relayPeer(socket: RelayedSocket | null | undefined): string | null {
  return socket?.[PEER] ?? socket?._parent?.[PEER] ?? null
}

const isLoopback = (addr: string) => addr === '::1' || addr.startsWith('127.')

/**
 * Adds the client HAProxy announced to X-Forwarded-For, as a reverse proxy
 * does with the address it received the call from: with one trusted proxy
 * (the default) that entry is the client, whatever the client wrote itself.
 * A client on the node (a reverse proxy installed there) is left out, its
 * own X-Forwarded-For already ends with the client.
 */
export function stampForwardedFor(req: Pick<http.IncomingMessage, 'headers' | 'socket'>) {
  const peer = relayPeer(req.socket)
  if (!peer || isLoopback(peer)) return
  const sent = req.headers['x-forwarded-for']
  req.headers['x-forwarded-for'] = sent ? `${sent}, ${peer}` : peer
}

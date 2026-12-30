// A call to Hubble Relay's gRPC API from the server, through the API server:
// a port-forward to a relay pod over a WebSocket (the same guarded transport
// and credentials as every cluster call, nothing opened on the ProxCenter
// host), HTTP/2 on top of it, and one GetFlows call whose answers are read
// until the relay ends the stream or a limit is reached. The relay must serve
// plain gRPC, its default (TLS on the relay is not supported).

import * as http2 from 'node:http2'
import { Duplex } from 'node:stream'
import WebSocket from 'ws'
import { buildGuardedTransport } from './ssrf'
import { splitCertKeyPem, type BuildKubeClientInput } from './client'
import { trimTrailingSlashes } from '../registries/imageRef'

export const RELAY_PORT = 4245
/** The subprotocol of a WebSocket port-forward: one byte of channel (0 data, 1 error), each channel opened by two bytes of port. */
const PORT_FORWARD_PROTOCOL = 'v4.channel.k8s.io'

export class RelayError extends Error {
  constructor(message: string, readonly code: 'forbidden' | 'unreachable' | 'timeout' | 'blocked' | 'relay' | 'too_large') {
    super(message)
  }
}

function wsOptions(input: BuildKubeClientInput) {
  const tls: { caData?: string; certData?: string; keyData?: string; serverName?: string; insecure?: boolean } = {
    caData: input.caData || undefined,
    serverName: input.serverName || undefined,
    insecure: input.insecure,
  }
  const headers: Record<string, string> = {}
  if (input.cred.type === 'token') headers.Authorization = `Bearer ${input.cred.value}`
  else {
    const { certPem, keyPem } = splitCertKeyPem(input.cred.value)
    tls.certData = certPem
    tls.keyData = keyPem
  }
  const { agent } = buildGuardedTransport(tls)
  return { agent: agent as any, headers, handshakeTimeout: 10_000, maxPayload: 4 * 1024 * 1024, followRedirects: false }
}

export function portForwardPath(basePath: string, namespace: string, pod: string, port: number): string {
  return `${basePath}/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(pod)}/portforward?ports=${port}`
}

/** The kind of refusal behind a failed WebSocket handshake. */
function refusal(status: number | undefined): RelayError {
  if (status === 401 || status === 403) return new RelayError(`port-forward refused (HTTP ${status})`, 'forbidden')
  return new RelayError(`port-forward failed (HTTP ${status ?? '?'})`, 'unreachable')
}

/**
 * A Duplex carrying one TCP connection to the pod's port: writes go out on
 * channel 0, channel 0 frames come back as reads (their two-byte port header
 * dropped), an error frame on channel 1 destroys the stream.
 */
export function portForward(input: BuildKubeClientInput, namespace: string, pod: string, port: number): Promise<Duplex> {
  const url = new URL(input.server)
  const wsUrl = `wss://${url.host}${portForwardPath(trimTrailingSlashes(url.pathname), namespace, pod, port)}`
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, [PORT_FORWARD_PROTOCOL], wsOptions(input))
    // Each channel (0: data, 1: error) opens with a two-byte port header.
    let dataHeaderSeen = false
    let errorHeaderSeen = false
    let errorText = ''
    const stream = new Duplex({
      read() {},
      write(chunk: Buffer, _enc, cb) {
        if (ws.readyState !== WebSocket.OPEN) { cb(new Error('port-forward closed')); return }
        ws.send(Buffer.concat([Buffer.from([0]), chunk]), cb)
      },
      final(cb) { cb() },
      destroy(err, cb) {
        try { ws.terminate() } catch { /* already closed */ }
        cb(err)
      },
    })
    let opened = false
    // Before the stream is handed over, a failure rejects the call: nobody listens on the stream yet,
    // so it is closed without an error event (an unheard 'error' would be an uncaught exception).
    const fail = (err: RelayError) => {
      if (opened) stream.destroy(err)
      else { reject(err); stream.destroy() }
    }
    ws.on('open', () => { opened = true; resolve(stream) })
    ws.on('message', (data: Buffer) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
      if (!buf.length) return
      const channel = buf[0]
      let payload = buf.subarray(1)
      if (channel === 0 && !dataHeaderSeen) {
        dataHeaderSeen = true
        payload = payload.subarray(2)
      } else if (channel === 1 && !errorHeaderSeen) {
        errorHeaderSeen = true
        payload = payload.subarray(2)
      }
      if (!payload.length) return
      if (channel === 0) stream.push(payload)
      else if (channel === 1 && errorText.length < 500) {
        errorText += payload.toString('utf8').slice(0, 500)
        fail(new RelayError(`port-forward: ${errorText}`, 'unreachable'))
      }
    })
    ws.on('close', () => { stream.push(null) })
    ws.on('unexpected-response', (_req, res) => fail(refusal(res.statusCode)))
    ws.on('error', (err) => fail(err.message.startsWith('SSRF guard') ? new RelayError(err.message, 'blocked') : new RelayError(err.message, 'unreachable')))
  })
}

/** A gRPC message: flag 0 (not compressed), length on 4 bytes, the message. */
export function grpcFrame(message: Uint8Array): Buffer {
  const head = Buffer.alloc(5)
  head.writeUInt32BE(message.length, 1)
  return Buffer.concat([head, Buffer.from(message)])
}

/** Splits gRPC frames off the front of `buf`; returns the complete messages and what is left. */
export function readFrames(buf: Buffer): { messages: Buffer[]; rest: Buffer } {
  const messages: Buffer[] = []
  let pos = 0
  while (buf.length - pos >= 5) {
    if (buf[pos] !== 0) throw new RelayError('compressed gRPC message', 'relay')
    const len = buf.readUInt32BE(pos + 1)
    if (buf.length - pos - 5 < len) break
    messages.push(buf.subarray(pos + 5, pos + 5 + len))
    pos += 5 + len
  }
  return { messages, rest: buf.subarray(pos) }
}

export interface StreamLimits {
  timeoutMs: number
  maxBytes: number
  /** Stop once this many messages came back (the server may keep streaming). */
  maxMessages: number
}

/**
 * A server-streaming gRPC call over `connection`: every message the server
 * sends, until it ends the stream (grpc-status checked) or a limit is reached.
 */
export function grpcServerStream(connection: Duplex, path: string, request: Uint8Array, limits: StreamLimits): Promise<Buffer[]> {
  return new Promise((resolve, reject) => {
    // Plain HTTP/2 inside the port-forward, itself a TLS WebSocket to the API server: the scheme
    // only tells Node not to wrap the stream in TLS again (the relay serves plain gRPC).
    const session = http2.connect('http://hubble-relay', { createConnection: () => connection as any }) // NOSONAR: tunnelled in TLS
    const out: Buffer[] = []
    let pending: Buffer = Buffer.alloc(0)
    let received = 0
    let settled = false
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { session.destroy() } catch { /* closed */ }
      connection.destroy()
      if (err) reject(err)
      else resolve(out)
    }
    const timer = setTimeout(() => (out.length ? finish() : finish(new RelayError('Hubble Relay did not answer in time', 'timeout'))), limits.timeoutMs)
    session.on('error', (e) => finish(e instanceof RelayError ? e : new RelayError(e.message, 'unreachable')))
    const req = session.request({ ':method': 'POST', ':path': path, 'content-type': 'application/grpc', te: 'trailers' })
    const status = (h: http2.IncomingHttpHeaders) => {
      const code = h['grpc-status']
      if (code === undefined) return
      if (String(code) === '0') { finish(); return }
      const message = String(h['grpc-message'] ?? 'status ' + String(code)).slice(0, 300)
      finish(new RelayError(`Hubble Relay: ${message}`, 'relay'))
    }
    req.on('response', (h) => {
      if (h[':status'] !== 200) finish(new RelayError(`Hubble Relay answered HTTP ${h[':status']}`, 'relay'))
      else status(h)
    })
    req.on('trailers', status)
    req.on('data', (chunk: Buffer) => {
      received += chunk.length
      if (received > limits.maxBytes) { finish(out.length ? undefined : new RelayError('answer too large', 'too_large')); return }
      try {
        const { messages, rest } = readFrames(Buffer.concat([pending, chunk]))
        pending = rest
        for (const m of messages) {
          out.push(m)
          if (out.length >= limits.maxMessages) { finish(); return }
        }
      } catch (e) {
        finish(e as Error)
      }
    })
    req.on('end', () => finish())
    req.on('error', (e) => finish(e instanceof RelayError ? e : new RelayError(e.message, 'unreachable')))
    req.end(grpcFrame(request))
  })
}

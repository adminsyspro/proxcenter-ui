import WebSocket from 'ws'
import { buildGuardedTransport } from '../server/ssrf'
import { splitCertKeyPem } from '../server/client'
import type { SanitizedCredential } from '../types'
import { execPath, EXEC_PROTOCOL } from './endpoint'
import type { PodTarget } from './target'
import { trimTrailingSlashes } from '../registries/imageRef'

// A short command in a container, run from the server (the file browser):
// stdout collected up to a cap, stderr kept short, the exit status read from
// the status channel. Same guarded transport as every cluster call.

export const EXEC_TIMEOUT_MS = 20_000

export interface ExecOutcome {
  stdout: Buffer
  stderr: string
  /** 0 on success, the command's exit code otherwise, -1 when the status says nothing usable. */
  exitCode: number
  /** stdout went past maxBytes and was cut there. */
  truncated: boolean
  /** The API server's refusal (no such container, no shell, forbidden), when it refused. */
  failure?: string
}

/** The exit code of a v4 status message: Success, or the ExitCode cause of a NonZeroExitCode failure. */
export function exitCodeOf(status: any): { code: number; failure?: string } {
  if (status?.status === 'Success') return { code: 0 }
  const cause = (status?.details?.causes ?? []).find((c: any) => c?.reason === 'ExitCode')
  if (status?.reason === 'NonZeroExitCode' && cause) return { code: Number(cause.message) || -1 }
  return { code: -1, failure: typeof status?.message === 'string' ? status.message.slice(0, 500) : 'exec failed' }
}

function wsOptions(cred: SanitizedCredential) {
  const tls: { caData?: string; certData?: string; keyData?: string; serverName?: string; insecure?: boolean } = {
    caData: cred.caDataPem || undefined,
    serverName: cred.tlsServerName || undefined,
    insecure: cred.insecureSkipTlsVerify,
  }
  const headers: Record<string, string> = {}
  if (cred.credentialType === 'token') headers.Authorization = `Bearer ${cred.credential}`
  else {
    const { certPem, keyPem } = splitCertKeyPem(cred.credential)
    tls.certData = certPem
    tls.keyData = keyPem
  }
  const { agent } = buildGuardedTransport(tls)
  return { agent: agent as any, headers, handshakeTimeout: 10_000, maxPayload: 4 * 1024 * 1024, followRedirects: false }
}

export function runInPod(cred: SanitizedCredential, target: PodTarget, command: string[], opts: { maxBytes: number; timeoutMs?: number }): Promise<ExecOutcome> {
  const url = new URL(cred.apiServerUrl)
  const wsUrl = `wss://${url.host}${execPath(trimTrailingSlashes(url.pathname), target, command, { tty: false, stdin: false })}`
  return new Promise((resolve) => {
    const out: Buffer[] = []
    let size = 0
    let truncated = false
    let stderr = ''
    let status: { code: number; failure?: string } | null = null
    let settled = false
    const ws = new WebSocket(wsUrl, [EXEC_PROTOCOL], wsOptions(cred))
    const finish = (extra?: Partial<ExecOutcome>) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { ws.terminate() } catch { /* already closed */ }
      resolve({ stdout: Buffer.concat(out), stderr, exitCode: status?.code ?? -1, truncated, ...(status?.failure ? { failure: status.failure } : {}), ...extra })
    }
    const timer = setTimeout(() => finish({ failure: 'timeout' }), opts.timeoutMs ?? EXEC_TIMEOUT_MS)
    ws.on('message', (data: Buffer) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
      if (!buf.length) return
      const channel = buf[0]
      const payload = buf.subarray(1)
      if (channel === 1) {
        const room = opts.maxBytes - size
        if (payload.length > room) {
          out.push(payload.subarray(0, Math.max(0, room)))
          size = opts.maxBytes
          truncated = true
          finish()
          return
        }
        out.push(payload)
        size += payload.length
      } else if (channel === 2) {
        if (stderr.length < 2000) stderr += payload.toString('utf8').slice(0, 2000 - stderr.length)
      } else if (channel === 3) {
        try { status = exitCodeOf(JSON.parse(payload.toString('utf8'))) } catch { status = { code: -1, failure: 'exec failed' } }
      }
    })
    ws.on('close', () => finish())
    ws.on('unexpected-response', (_req, res) => {
      finish({ failure: res.statusCode === 403 ? 'forbidden' : `HTTP ${res.statusCode}` })
    })
    ws.on('error', (err) => finish({ failure: err.message.startsWith('SSRF guard') ? 'blocked' : 'unreachable' }))
  })
}

// The active NodeRestriction test: a dry-run creation of a Node while
// impersonating a node of the cluster. Nothing is created; the attempt shows in
// the cluster's audit log under ProxCenter's credential (impersonatedUser = the node).
// The impersonation headers are set on this one request, never on the shared KubeConfig.
import * as https from 'node:https'
import type { KubeConfig } from '@kubernetes/client-node'
import type { NodeRestrictionResult } from '../audit/inventory'
import { trimEndChar } from '@/lib/trimChars'

/** The provider-wide setting that allows the active test (off by default). */
export const NODE_PROBE_SETTING_KEY = 'k8s.audit.nodeRestrictionProbe'
export const PROBE_NODE_NAME = 'pxc-noderestriction-probe'
const TIMEOUT_MS = 10_000
const MAX_BYTES = 64 * 1024

/** What the cluster answered, read into a verdict. */
export function readProbeAnswer(status: number, message: string): NodeRestrictionResult {
  if (status >= 200 && status < 300) return { state: 'disabled', source: 'probe' }
  if (status === 403 && /is not allowed to modify node/i.test(message)) return { state: 'enabled', source: 'probe' }
  if (status === 403 && /cannot impersonate/i.test(message)) return { state: 'unknown', reason: 'impersonation_denied' }
  if (status === 403 && /cannot create resource "nodes"/i.test(message)) return { state: 'unknown', reason: 'not_authorized' }
  return { state: 'unknown', reason: 'error' }
}

export async function probeNodeRestriction(kc: KubeConfig, nodeName: string): Promise<NodeRestrictionResult> {
  const server = kc.getCurrentCluster()?.server
  if (!server) return { state: 'unknown', reason: 'error' }
  const body = JSON.stringify({ apiVersion: 'v1', kind: 'Node', metadata: { name: PROBE_NODE_NAME } })
  const opts: https.RequestOptions = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Content-Length': Buffer.byteLength(body),
    },
  }
  try {
    // Sets the guarded agent and the credential headers, then the impersonation on top.
    await kc.applyToHTTPSOptions(opts)
    opts.headers = { ...opts.headers, 'Impersonate-User': `system:node:${nodeName}`, 'Impersonate-Group': ['system:nodes', 'system:authenticated'] }
  } catch {
    return { state: 'unknown', reason: 'error' }
  }
  const url = `${trimEndChar(server, '/')}/api/v1/nodes?dryRun=All`
  return new Promise<NodeRestrictionResult>(resolve => {
    const req = https.request(url, opts, res => {
      let size = 0
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => {
        size += c.length
        if (size > MAX_BYTES) {
          // A refusal is a few hundred bytes: anything this large is not an answer worth reading.
          req.destroy(new Error('probe answer too large'))
          resolve({ state: 'unknown', reason: 'error' })
          return
        }
        chunks.push(c)
      })
      res.on('end', () => {
        let message = ''
        try { message = String(JSON.parse(Buffer.concat(chunks).toString('utf8'))?.message ?? '') } catch { message = '' }
        resolve(readProbeAnswer(res.statusCode ?? 0, message))
      })
      res.on('error', () => resolve({ state: 'unknown', reason: 'error' }))
    })
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('probe timeout')))
    req.on('error', () => resolve({ state: 'unknown', reason: 'error' }))
    req.end(body)
  })
}

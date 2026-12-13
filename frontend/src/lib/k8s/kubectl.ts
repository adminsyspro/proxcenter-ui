// The kubectl console runs in the orchestrator, with kubectl's own command
// code: no binary, no shell, a list of subcommands, 30 s and 1 MB per command
// (internal/kubeconsole). The cluster's credential travels in the body of each
// call and is never kept there.

import { orchestratorFetch, parseOrchestratorError } from '@/lib/orchestrator/client'
import type { SanitizedCredential } from './types'
import { accessOf } from './helm/actions'
import type { Impersonation } from './relay/actAs'

export interface KubectlResult {
  output: string
  exitCode: number
  truncated?: boolean
  timedOut?: boolean
  durationMs: number
}

export type KubectlCall =
  | { ok: true; value: KubectlResult; status?: undefined; code?: undefined; error?: undefined }
  | { ok: false; status: number; code: string; error: string; value?: undefined }

/** Above the orchestrator's 30 s per command: its answer, even a timed-out one, comes back. */
const CALL_TIMEOUT_MS = 45_000

/** Runs one kubectl command line; `namespace` is the default one, the line's -n wins. */
export async function runKubectl(clusterId: string, cred: SanitizedCredential, command: string, namespace?: string, as?: Impersonation): Promise<KubectlCall> {
  try {
    const value = await orchestratorFetch<KubectlResult>('/k8s/kubectl/run', {
      method: 'POST',
      body: { cluster: accessOf(clusterId, cred, as), command, ...(namespace ? { namespace } : {}) },
      timeout: CALL_TIMEOUT_MS,
    })
    return { ok: true, value }
  } catch (e) {
    const parsed = parseOrchestratorError(e)
    if (!parsed) return { ok: false, status: 502, code: 'orchestrator_unavailable', error: 'The orchestrator does not answer.' }
    const code = typeof parsed.details?.code === 'string' ? parsed.details.code : 'invalid_request'
    return { ok: false, status: parsed.status, code, error: parsed.message }
  }
}

// src/lib/k8s/provision/orchestratorStatus.ts
// What a provisioning route answers when the orchestrator refused or failed a
// call. orchestratorFetch throws "Orchestrator <status>: <body>"; the body of a
// provisioning refusal is { error, code }. The route passes on the status and
// the code, never the raw text: a code is what the UI translates, and the
// text of a server fault is not for the caller. Two answers of the K8S
// add-on quota pass on whole: the 403 K8S_NODE_QUOTA with its figures, and the
// 503 of a node count the orchestrator cannot read.

import { K8S_NODE_COUNT_UNAVAILABLE, quotaRefusalBody, readQuotaRefusal, type K8sNodeQuotaFigures } from '@/lib/k8s/license/nodeQuota'

const PASSED_THROUGH = new Set([400, 403, 404, 409, 422, 424])

/** Codes the orchestrator's provisioning routes answer with (internal/api/provisioning.go). */
export type ProvisionErrorCode =
  | 'invalid_request'
  | 'connection_busy'
  | 'cluster_name_active'
  | 'ssh_access_required'
  | 'CONNECTION_LICENSE_EXCLUDED'
  | 'run_not_changeable'
  | 'workers_not_changeable'
  | 'upgrade_unsupported'
  | 'invalid_settings'
  | 'secrets_unavailable'
  | 'etcd_unsupported'
  | 'invalid_etcd'
  | 'not_found'
  | 'conflict'
  | 'unavailable'
  | 'K8S_NODE_QUOTA'
  | 'k8s_node_count_unavailable'

const KNOWN_CODES = new Set<string>([
  'invalid_request', 'connection_busy', 'cluster_name_active', 'ssh_access_required', 'CONNECTION_LICENSE_EXCLUDED',
  'run_not_changeable', 'workers_not_changeable', 'upgrade_unsupported', 'invalid_settings', 'secrets_unavailable',
  'etcd_unsupported', 'invalid_etcd',
])

export interface OrchestratorFailure {
  status: number
  code: ProvisionErrorCode
  /** The orchestrator's sentence, kept only for a request the caller can correct (validation). */
  message?: string
  /** The figures of a K8S_NODE_QUOTA refusal. */
  quota?: K8sNodeQuotaFigures
}

function bodyOf(error: string | undefined): { error?: unknown; code?: unknown } {
  try {
    return JSON.parse((error as string).replace(/^Orchestrator \d{3}:\s*/, ''))
  } catch {
    return {}
  }
}

export function orchestratorStatus(error: string | undefined): number {
  const m = typeof error === 'string' ? /^Orchestrator (\d{3})/.exec(error) : null
  const status = m ? Number(m[1]) : 0
  return PASSED_THROUGH.has(status) ? status : 502
}

function codeForStatus(status: number): ProvisionErrorCode {
  if (status === 404) return 'not_found'
  if (status === 409) return 'conflict'

  return 'invalid_request'
}

export function orchestratorFailure(error: string | undefined): OrchestratorFailure {
  if (typeof error === 'string' && error.startsWith('Orchestrator 503') && bodyOf(error).code === K8S_NODE_COUNT_UNAVAILABLE) {
    return { status: 503, code: K8S_NODE_COUNT_UNAVAILABLE }
  }
  const status = orchestratorStatus(error)
  if (status === 502) return { status, code: 'unavailable' }

  // A body that is not JSON reads as {}: only the status is known.
  const body = bodyOf(error)
  const quota = status === 403 ? readQuotaRefusal(body) : null
  if (quota) return { status, code: 'K8S_NODE_QUOTA', quota }
  const code: ProvisionErrorCode = typeof body.code === 'string' && KNOWN_CODES.has(body.code)
    ? (body.code as ProvisionErrorCode)
    : codeForStatus(status)
  const message = code === 'invalid_request' && typeof body.error === 'string' ? body.error : undefined
  return { status, code, message }
}

/** The JSON body a provisioning route answers a failed orchestrator call with. */
export function failureBody(f: OrchestratorFailure): { error: ProvisionErrorCode; message?: string } | ReturnType<typeof quotaRefusalBody> {
  if (f.quota) return quotaRefusalBody(f.quota)
  return f.message ? { error: f.code, message: f.message } : { error: f.code }
}

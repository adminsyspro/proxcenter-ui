// Rollback and uninstall run in the orchestrator, with the Helm SDK. The
// cluster's credential travels in the body of each call and is never kept
// there; an operation runs in the background and is followed by its id.

import { orchestratorFetch, orchestratorPath, parseOrchestratorError } from '@/lib/orchestrator/client'
import type { SanitizedCredential } from '../types'

export type HelmOperationStatus = 'running' | 'succeeded' | 'failed'

export interface HelmOperation {
  id: string
  kind: 'rollback' | 'uninstall' | 'install'
  clusterId: string
  namespace: string
  release: string
  revision?: number
  keepHistory?: boolean
  /** The infrastructure brick an install operation installs (proxmox-csi, metallb). */
  brick?: string
  /** The chart version a brick install puts in place. */
  version?: string
  status: HelmOperationStatus
  error?: string
  startedAt: string
  finishedAt?: string
}

export type HelmCallResult = { ok: true; value: HelmOperation; status?: undefined; code?: undefined; error?: undefined } | { ok: false; status: number; code: string; error: string; value?: undefined }

function accessOf(clusterId: string, cred: SanitizedCredential) {
  return {
    clusterId,
    server: cred.apiServerUrl,
    credentialType: cred.credentialType,
    credential: cred.credential,
    ...(cred.caDataPem ? { caData: cred.caDataPem } : {}),
    ...(cred.tlsServerName ? { serverName: cred.tlsServerName } : {}),
    ...(cred.insecureSkipTlsVerify ? { insecure: true } : {}),
  }
}

/** The orchestrator's refusal as a status and a stable code; anything else is 502 unreachable. */
function failure(e: unknown): HelmCallResult {
  const parsed = parseOrchestratorError(e)
  if (!parsed) return { ok: false, status: 502, code: 'orchestrator_unavailable', error: e instanceof Error ? e.message : 'orchestrator unavailable' }
  const code = typeof parsed.details?.code === 'string' ? parsed.details.code : 'invalid_request'
  return { ok: false, status: parsed.status, code, error: parsed.message }
}

async function call(path: string, body?: unknown): Promise<HelmCallResult> {
  try {
    const value = await orchestratorFetch<HelmOperation>(path, body === undefined ? {} : { method: 'POST', body })
    return { ok: true, value }
  } catch (e) {
    return failure(e)
  }
}

export function startHelmRollback(clusterId: string, cred: SanitizedCredential, namespace: string, release: string, revision: number): Promise<HelmCallResult> {
  return call('/k8s/helm/rollback', { cluster: accessOf(clusterId, cred), namespace, release, revision })
}

export function startHelmUninstall(clusterId: string, cred: SanitizedCredential, namespace: string, release: string, keepHistory: boolean): Promise<HelmCallResult> {
  return call('/k8s/helm/uninstall', { cluster: accessOf(clusterId, cred), namespace, release, keepHistory })
}

/** Installs or upgrades an infrastructure brick from the orchestrator's embedded chart, then applies manifests. */
export function startHelmInstall(clusterId: string, cred: SanitizedCredential, brick: string, values: Record<string, unknown>, manifests: string[]): Promise<HelmCallResult> {
  return call('/k8s/helm/install', { cluster: accessOf(clusterId, cred), brick, values, manifests })
}

/** The bricks the orchestrator embeds and their chart versions; empty when it cannot say. */
export async function listHelmBricks(): Promise<Record<string, string>> {
  try {
    const r = await orchestratorFetch<{ bricks?: { name: string; chartVersion: string }[] }>('/k8s/helm/bricks')
    return Object.fromEntries((r.bricks ?? []).map(b => [b.name, b.chartVersion]))
  } catch {
    return {}
  }
}

export function getHelmOperation(id: string): Promise<HelmCallResult> {
  return call(orchestratorPath`/k8s/helm/operations/${id}`)
}

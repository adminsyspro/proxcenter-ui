// Rollback, uninstall, install and upgrade run in the orchestrator, with the Helm SDK. The
// cluster's credential travels in the body of each call and is never kept
// there; an operation runs in the background and is followed by its id.

import { orchestratorFetch, orchestratorPath, parseOrchestratorError } from '@/lib/orchestrator/client'
import type { SanitizedCredential } from '../types'
import type { ChartSource } from './sourceRepo'
import type { Impersonation } from '../relay/actAs'

export type HelmOperationStatus = 'running' | 'succeeded' | 'failed'

export interface HelmOperation {
  id: string
  kind: 'rollback' | 'uninstall' | 'install' | 'upgrade'
  clusterId: string
  namespace: string
  release: string
  revision?: number
  keepHistory?: boolean
  /** The infrastructure brick an install operation installs (proxmox-csi, metallb). */
  brick?: string
  /** The chart a catalog install or upgrade puts in place. */
  chart?: string
  /** The chart version an install or an upgrade puts in place. */
  version?: string
  status: HelmOperationStatus
  error?: string
  startedAt: string
  finishedAt?: string
}

export type HelmCallResult = { ok: true; value: HelmOperation; status?: undefined; code?: undefined; error?: undefined } | { ok: false; status: number; code: string; error: string; value?: undefined }

/**
 * What the orchestrator needs to reach a cluster, sent with each call and never
 * kept there; `as`, a project member the call acts as in the cluster.
 */
export function accessOf(clusterId: string, cred: SanitizedCredential, as?: Impersonation) {
  return {
    clusterId,
    server: cred.apiServerUrl,
    credentialType: cred.credentialType,
    credential: cred.credential,
    ...(cred.caDataPem ? { caData: cred.caDataPem } : {}),
    ...(cred.tlsServerName ? { serverName: cred.tlsServerName } : {}),
    ...(cred.insecureSkipTlsVerify ? { insecure: true } : {}),
    ...(as ? { impersonate: { user: as.user, groups: as.groups } } : {}),
  }
}

/** The orchestrator's refusal as a status and a stable code; anything else is 502 unreachable. */
function failure(e: unknown): HelmCallResult {
  const parsed = parseOrchestratorError(e)
  if (!parsed) return { ok: false, status: 502, code: 'orchestrator_unavailable', error: e instanceof Error ? e.message : 'orchestrator unavailable' }
  const code = typeof parsed.details?.code === 'string' ? parsed.details.code : 'invalid_request'
  return { ok: false, status: parsed.status, code, error: parsed.message }
}

async function call(path: string, body?: unknown, timeout?: number): Promise<HelmCallResult> {
  try {
    const value = await orchestratorFetch<HelmOperation>(path, {
      ...(body === undefined ? {} : { method: 'POST', body }),
      ...(timeout === undefined ? {} : { timeout }),
    })
    return { ok: true, value }
  } catch (e) {
    return failure(e)
  }
}

export function startHelmRollback(clusterId: string, cred: SanitizedCredential, namespace: string, release: string, revision: number, as?: Impersonation): Promise<HelmCallResult> {
  return call('/k8s/helm/rollback', { cluster: accessOf(clusterId, cred, as), namespace, release, revision })
}

export function startHelmUninstall(clusterId: string, cred: SanitizedCredential, namespace: string, release: string, keepHistory: boolean, as?: Impersonation): Promise<HelmCallResult> {
  return call('/k8s/helm/uninstall', { cluster: accessOf(clusterId, cred, as), namespace, release, keepHistory })
}

/** Installs or upgrades an infrastructure brick from the orchestrator's embedded chart, then applies manifests. */
export function startHelmInstall(clusterId: string, cred: SanitizedCredential, brick: string, values: Record<string, unknown>, manifests: string[]): Promise<HelmCallResult> {
  return call('/k8s/helm/install', { cluster: accessOf(clusterId, cred), brick, values, manifests })
}

/** A catalog chart to install or upgrade to; `values` is the delta against the chart's defaults, as JSON. */
export interface ReleaseChartRequest { source: ChartSource; version: string; digest: string; namespace: string; release: string; values: string }

/**
 * How long the install call waits: the orchestrator reads the release name
 * in the cluster first, within 15 s (its installCheckWait), so that a slow
 * cluster comes back as cluster_unreachable, not as a timeout here.
 */
export const RELEASE_INSTALL_TIMEOUT_MS = 20_000

/** Starts `helm install` of a catalog chart; the orchestrator fetches the archive and checks its digest. */
export function startReleaseInstall(clusterId: string, cred: SanitizedCredential, req: ReleaseChartRequest, as?: Impersonation): Promise<HelmCallResult> {
  return call('/k8s/helm/release/install', { cluster: accessOf(clusterId, cred, as), ...req }, RELEASE_INSTALL_TIMEOUT_MS)
}

/** Starts `helm upgrade` of an existing release to a catalog chart. */
export function startReleaseUpgrade(clusterId: string, cred: SanitizedCredential, req: ReleaseChartRequest, as?: Impersonation): Promise<HelmCallResult> {
  return call('/k8s/helm/release/upgrade', { cluster: accessOf(clusterId, cred, as), ...req })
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

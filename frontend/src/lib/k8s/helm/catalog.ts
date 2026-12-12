// The Artifact Hub catalog and the chart inspection, read through the
// orchestrator. Nothing here keeps a credential; a failure is a status and a
// stable code, never the orchestrator's own text.

import { orchestratorFetch, parseOrchestratorError } from '@/lib/orchestrator/client'
import type { ChartSource } from './sourceRepo'

export interface CatalogPackage { id: string; name: string; description: string; version: string; appVersion: string; logoImageId: string; stars: number; official: boolean; signed: boolean; deprecated: boolean; hasSchema: boolean; repo: { name: string; displayName: string; organization: string; official: boolean; verifiedPublisher: boolean }; security?: { critical: number; high: number; medium: number; low: number; unknown: number } }
export interface CatalogDetail extends CatalogPackage { readme: string; kubeVersion: string; versions: { version: string; appVersion?: string; ts: number; prerelease: boolean }[]; images: string[] }
export interface ChartInfo { name: string; version: string; appVersion: string; kubeVersion: string; dependencies: { name: string; version: string; repository: string }[]; values: string; schema: string; digest: string }
export type CatalogCall<T> = { ok: true; value: T; status?: undefined; code?: undefined } | { ok: false; status: number; code: string; value?: undefined }

const CATALOG_TIMEOUT_MS = 20_000
// The orchestrator bounds an inspection to 50 s and nginx cuts at 60 s.
const INSPECT_TIMEOUT_MS = 55_000

function failure(e: unknown): CatalogCall<never> {
  const parsed = parseOrchestratorError(e)
  // No answer, or a refusal of ProxCenter itself (its API key, its licence): never passed on as the user's own 401/403.
  if (!parsed || parsed.status === 401 || parsed.status === 403) return { ok: false, status: 502, code: 'orchestrator_unavailable' }
  const code = parsed.details?.code
  return { ok: false, status: parsed.status, code: typeof code === 'string' && /^[a-z_]+$/.test(code) ? code : 'orchestrator_unavailable' }
}

async function post<T>(path: string, body: unknown, timeout: number, signal?: AbortSignal): Promise<CatalogCall<T>> {
  try {
    return { ok: true, value: await orchestratorFetch<T>(path, { method: 'POST', body, timeout, ...(signal ? { signal } : {}) }) }
  } catch (e) {
    return failure(e)
  }
}

export async function searchCatalog(q: { text: string; offset: number; limit: number; official: boolean; verified: boolean }): Promise<CatalogCall<{ packages: CatalogPackage[]; total: number }>> {
  const r = await post<{ packages?: CatalogPackage[]; total?: number }>('/k8s/helm/catalog/search', q, CATALOG_TIMEOUT_MS)
  if (!r.ok) return { ok: false, status: r.status, code: r.code }
  return { ok: true, value: { packages: r.value?.packages ?? [], total: r.value?.total ?? 0 } }
}

export function getCatalogPackage(repo: string, chart: string, version?: string): Promise<CatalogCall<CatalogDetail>> {
  return post<CatalogDetail>('/k8s/helm/catalog/package', { repo, chart, ...(version ? { version } : {}) }, CATALOG_TIMEOUT_MS)
}

/**
 * Inspects a chart. `signal` is the caller's request: when the browser drops it (the user switched version or
 * closed the sheet), the orchestrator call is aborted too, so the abandoned download frees its inspection slot.
 */
export function inspectChart(source: ChartSource, version?: string, signal?: AbortSignal): Promise<CatalogCall<ChartInfo>> {
  return post<ChartInfo>('/k8s/helm/chart/inspect', { source, ...(version ? { version } : {}) }, INSPECT_TIMEOUT_MS, signal)
}

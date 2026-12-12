// Trivy Operator's vulnerability reports, with the guarded client and the
// per-call deadline of the other cluster reads. A report holds every finding
// of an image (often 100 KB and more), so the list asks for metadata only
// (PartialObjectMetadataList: names, labels, resourceVersion) and reads in
// full only the reports not summarised yet, DECODE_PER_CALL at most per
// call, four at a time. A summary is kept by resourceVersion: a rescan
// rewrites the report and bumps it. The drawer reads one report in full.
// Trivy names a Deployment's pods by their ReplicaSet: one more
// metadata-only list maps each ReplicaSet to its Deployment.

import { ApisApi, AppsV1Api, CustomObjectsApi, setHeaderOptions } from '@kubernetes/client-node'
import type { K8sErrorCode } from './errors'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { groupVersions } from './discovery'
import {
  TRIVY_GROUP, VULN_PLURAL, detailFromReport, replicaSetOwners, rowFromMetadata, rowFromReport, sortRows, withDeployments,
  type VulnDetail, type VulnRow,
} from '../vulnerabilities/model'

const PER_CALL_TIMEOUT_MS = 10_000
/** Reports listed in one call; `truncated` beyond. */
export const VULN_REPORT_CAP = 2_000
/** Reports read in full by one call; the rest come with the next refresh. */
export const DECODE_PER_CALL = 50
const DECODE_CONCURRENCY = 4
const SUMMARY_CACHE_MAX = 10_000
const METADATA_ONLY = setHeaderOptions('Accept', 'application/json;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1')

type OpResult<T> = { ok: boolean; errorCode?: K8sErrorCode; value?: T }

function withDeadline<T>(p: Promise<T>, ms = PER_CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${ms}ms deadline`)), ms)
    void p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

const summaries = new Map<string, VulnRow>()

export function clearVulnerabilityCache(): void {
  summaries.clear()
}

function remember(key: string, row: VulnRow): void {
  if (summaries.size >= SUMMARY_CACHE_MAX) {
    const oldest = summaries.keys().next().value
    if (oldest !== undefined) summaries.delete(oldest)
  }
  summaries.set(key, row)
}

type Apis = { custom: CustomObjectsApi; apis: ApisApi; apps: AppsV1Api }

function apisOf(input: BuildKubeClientInput): Apis | null {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return null
  return { custom: built.makeApiClient(CustomObjectsApi), apis: built.makeApiClient(ApisApi), apps: built.makeApiClient(AppsV1Api) }
}

async function trivyVersion(input: BuildKubeClientInput, api: Apis): Promise<string | null> {
  return (await groupVersions(input, api.apis)).get(TRIVY_GROUP) ?? null
}

export interface VulnList {
  rows: VulnRow[]
  truncated: boolean
}

type Listed = { meta: any; row: VulnRow }

/** Every report of the cluster, summarised; reports beyond the per-call budget come back `pending`. */
export async function listVulnerabilities(input: BuildKubeClientInput): Promise<OpResult<VulnList>> {
  const api = apisOf(input)
  if (!api) return { ok: false, errorCode: 'config' }
  try {
    const version = await trivyVersion(input, api)
    if (!version) return { ok: false, errorCode: 'not_found' }
    const list: any = await withDeadline(api.custom.listClusterCustomObject(
      { group: TRIVY_GROUP, version, plural: VULN_PLURAL, limit: VULN_REPORT_CAP },
      METADATA_ONLY,
    ))
    const listed: Listed[] = (Array.isArray(list?.items) ? list.items : [])
      .map((i: any) => ({ meta: i?.metadata, row: rowFromMetadata(i?.metadata) }))
      .filter((l: { row: VulnRow | null }): l is Listed => l.row !== null)
    const keyOf = (l: Listed) => `${input.clusterId}/${l.row.namespace}/${l.row.name}/${l.meta?.resourceVersion ?? ''}`
    const missing = listed.filter(l => !summaries.has(keyOf(l))).slice(0, DECODE_PER_CALL)
    for (let i = 0; i < missing.length; i += DECODE_CONCURRENCY) {
      await Promise.all(missing.slice(i, i + DECODE_CONCURRENCY).map(async (l) => {
        try {
          const obj = await withDeadline(api.custom.getNamespacedCustomObject({ group: TRIVY_GROUP, version, namespace: l.row.namespace, plural: VULN_PLURAL, name: l.row.name }))
          const row = rowFromReport(obj)
          if (row) remember(keyOf(l), row)
        } catch {
          // An unreadable report keeps its metadata-only line.
        }
      }))
    }
    const rows = listed.map(l => summaries.get(keyOf(l)) ?? { ...l.row, pending: true })
    const owners = rows.some(r => r.workloadKind === 'ReplicaSet') ? await deploymentsOfReplicaSets(api.apps) : new Map<string, string>()
    return { ok: true, value: { rows: sortRows(withDeployments(rows, owners)), truncated: !!list?.metadata?.continue } }
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
}

/** The Deployment owning each ReplicaSet, from their metadata only; none when they cannot be read. */
async function deploymentsOfReplicaSets(apps: AppsV1Api): Promise<Map<string, string>> {
  try {
    const list: any = await withDeadline(apps.listReplicaSetForAllNamespaces({ limit: VULN_REPORT_CAP }, METADATA_ONLY))
    return replicaSetOwners(Array.isArray(list?.items) ? list.items : [])
  } catch {
    return new Map()
  }
}

/** One report with every finding. */
export async function getVulnerabilityReport(input: BuildKubeClientInput, namespace: string, name: string): Promise<OpResult<VulnDetail>> {
  const api = apisOf(input)
  if (!api) return { ok: false, errorCode: 'config' }
  try {
    const version = await trivyVersion(input, api)
    if (!version) return { ok: false, errorCode: 'not_found' }
    const obj = await withDeadline(api.custom.getNamespacedCustomObject({ group: TRIVY_GROUP, version, namespace, plural: VULN_PLURAL, name }))
    const detail = detailFromReport(obj)
    if (!detail) return { ok: false, errorCode: 'not_found' }
    if (detail.workloadKind !== 'ReplicaSet') return { ok: true, value: detail }
    const rs: any = await withDeadline(api.apps.readNamespacedReplicaSet({ namespace, name: detail.workloadName })).catch(() => null)
    const [named] = withDeployments([detail], replicaSetOwners(rs ? [rs] : []))
    return { ok: true, value: named as VulnDetail }
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
}

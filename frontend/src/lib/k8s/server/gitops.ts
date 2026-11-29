// Argo CD and Flux read from their custom resources, with the guarded client
// and per-call deadline of the other cluster reads. One discovery call finds
// the API groups served (cached a few minutes: installing Argo CD or Flux is
// rare), then one list per kind present, 500 objects at most each. A kind
// whose group is served but whose resource is not (Argo Rollouts without
// Argo CD) answers 404 and counts as absent. Nothing is polled here: the
// explorer reads on open and on refresh.

import { ApisApi, CustomObjectsApi, PatchStrategy, setHeaderOptions } from '@kubernetes/client-node'
import type { K8sErrorCode } from './errors'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import {
  GITOPS_KINDS, GITOPS_KIND_NAMES, FLUX_SOURCE_GROUP, FLUX_SOURCE_PLURALS, FLUX_RECONCILE_ANNOTATION,
  actionPatch, buildDetail, buildRows, fluxSourceOf,
  type GitOpsAction, type GitOpsDetail, type GitOpsKind, type GitOpsRow, type ListedObjects,
} from '../gitops/model'

const PER_CALL_TIMEOUT_MS = 10_000
/** Objects read per kind; `truncated` says there were more. */
export const GITOPS_LIST_CAP = 500
const DISCOVERY_TTL_MS = 5 * 60_000
const MERGE_PATCH = setHeaderOptions('Content-Type', PatchStrategy.MergePatch)
const FIELD_MANAGER = 'proxcenter'

type OpResult<T> = { ok: boolean; errorCode?: K8sErrorCode; value?: T }

function withDeadline<T>(p: Promise<T>, ms = PER_CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${ms}ms deadline`)), ms)
    p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

type Apis = { custom: CustomObjectsApi; apis: ApisApi }

function apisOf(input: BuildKubeClientInput): Apis | null {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return null
  return { custom: built.makeApiClient(CustomObjectsApi), apis: built.makeApiClient(ApisApi) }
}

/** Preferred version of each API group the cluster serves, by group name. */
const discovered = new Map<string, { versions: Map<string, string>; expiresAt: number }>()

export function clearGitOpsCache(): void {
  discovered.clear()
}

async function groupVersions(input: BuildKubeClientInput, apis: ApisApi): Promise<Map<string, string>> {
  const key = `${input.clusterId}:${input.credentialVersion}`
  const hit = discovered.get(key)
  if (hit && hit.expiresAt > Date.now()) return hit.versions
  const list: any = await withDeadline(apis.getAPIVersions())
  const versions = new Map<string, string>()
  for (const g of list?.groups ?? []) {
    const v = g?.preferredVersion?.version ?? g?.versions?.[0]?.version
    if (typeof g?.name === 'string' && typeof v === 'string') versions.set(g.name, v)
  }
  discovered.set(key, { versions, expiresAt: Date.now() + DISCOVERY_TTL_MS })
  return versions
}

export interface GitOpsList {
  argocd: boolean
  flux: boolean
  rows: GitOpsRow[]
  truncated: boolean
  /** Kinds served but unreadable (RBAC, timeout): their rows are missing. */
  failed: { kind: GitOpsKind; errorCode: K8sErrorCode }[]
}

type KindRead = { kind: GitOpsKind; items?: any[]; truncated?: boolean; absent?: boolean; errorCode?: K8sErrorCode }

async function listKind(custom: CustomObjectsApi, kind: GitOpsKind, version: string): Promise<KindRead> {
  const { group, plural } = GITOPS_KINDS[kind]
  try {
    const list: any = await withDeadline(custom.listClusterCustomObject({ group, version, plural, limit: GITOPS_LIST_CAP }))
    return { kind, items: Array.isArray(list?.items) ? list.items : [], truncated: !!list?.metadata?.continue }
  } catch (e) {
    const errorCode = classifyK8sError(e)
    return errorCode === 'not_found' ? { kind, absent: true } : { kind, errorCode }
  }
}

/** Every Argo CD and Flux object of the cluster, as rows. */
export async function listGitOps(input: BuildKubeClientInput): Promise<OpResult<GitOpsList>> {
  const api = apisOf(input)
  if (!api) return { ok: false, errorCode: 'config' }
  let versions: Map<string, string>
  try {
    versions = await groupVersions(input, api.apis)
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
  const served = GITOPS_KIND_NAMES.filter(k => versions.has(GITOPS_KINDS[k].group))
  const reads = await Promise.all(served.map(k => listKind(api.custom, k, versions.get(GITOPS_KINDS[k].group)!)))
  const listed: ListedObjects = {}
  const present = new Set<string>()
  const failed: GitOpsList['failed'] = []
  let truncated = false
  for (const r of reads) {
    if (r.absent) continue
    present.add(GITOPS_KINDS[r.kind].tool)
    if (r.errorCode) { failed.push({ kind: r.kind, errorCode: r.errorCode }); continue }
    listed[r.kind] = r.items
    truncated ||= !!r.truncated
  }
  // Nothing readable at all and every kind refused the same way: the cluster's answer, not an empty view.
  if (failed.length > 0 && Object.keys(listed).length === 0 && failed.every(f => f.errorCode === failed[0].errorCode)) {
    return { ok: false, errorCode: failed[0].errorCode }
  }
  return {
    ok: true,
    value: { argocd: present.has('argocd'), flux: present.has('flux'), rows: buildRows(listed), truncated, failed },
  }
}

async function versionOf(input: BuildKubeClientInput, api: Apis, group: string): Promise<string | null> {
  return (await groupVersions(input, api.apis)).get(group) ?? null
}

async function readObject(api: Apis, kind: GitOpsKind, version: string, namespace: string, name: string): Promise<any> {
  const { group, plural } = GITOPS_KINDS[kind]
  return withDeadline(api.custom.getNamespacedCustomObject({ group, version, namespace, plural, name }))
}

/** One object with its conditions, resources and history. */
export async function getGitOpsObject(input: BuildKubeClientInput, kind: GitOpsKind, namespace: string, name: string): Promise<OpResult<GitOpsDetail>> {
  const api = apisOf(input)
  if (!api) return { ok: false, errorCode: 'config' }
  try {
    const version = await versionOf(input, api, GITOPS_KINDS[kind].group)
    if (!version) return { ok: false, errorCode: 'not_found' }
    const obj = await readObject(api, kind, version, namespace, name)
    let applications: any[] = []
    if (kind === 'AppProject') {
      const apps = await listKind(api.custom, 'Application', version)
      applications = apps.items ?? []
    }
    return { ok: true, value: buildDetail(kind, obj, applications) }
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
}

export type GitOpsActionError = K8sErrorCode | 'not_allowed' | 'busy'

/** Asks the controller for a sync, a suspend or a resume. `requestedAt` lets a Flux caller follow the reconcile. */
export async function runGitOpsAction(
  input: BuildKubeClientInput,
  kind: GitOpsKind,
  namespace: string,
  name: string,
  action: GitOpsAction,
  now: Date = new Date(),
): Promise<{ ok: boolean; errorCode?: GitOpsActionError; value?: { requestedAt?: string } }> {
  const api = apisOf(input)
  if (!api) return { ok: false, errorCode: 'config' }
  try {
    const { group, plural } = GITOPS_KINDS[kind]
    const version = await versionOf(input, api, group)
    if (!version) return { ok: false, errorCode: 'not_found' }
    const obj = await readObject(api, kind, version, namespace, name)
    const planned = actionPatch(kind, obj, action, now)
    if (planned.ok === false) return { ok: false, errorCode: planned.error }
    if (GITOPS_KINDS[kind].tool === 'flux' && action === 'sync') await refreshFluxSource(input, api, kind, obj, now)
    await withDeadline(api.custom.patchNamespacedCustomObject(
      { group, version, namespace, plural, name, body: planned.patch, fieldManager: FIELD_MANAGER },
      MERGE_PATCH,
    ))
    const requestedAt = planned.patch.metadata?.annotations?.[FLUX_RECONCILE_ANNOTATION]
    return { ok: true, value: requestedAt ? { requestedAt } : {} }
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
}

/** The source first, as `flux reconcile --with-source` does; a source that cannot be refreshed does not stop the sync. */
async function refreshFluxSource(input: BuildKubeClientInput, api: Apis, kind: GitOpsKind, obj: any, now: Date): Promise<void> {
  const source = fluxSourceOf(kind, obj)
  if (!source) return
  try {
    const version = await versionOf(input, api, FLUX_SOURCE_GROUP)
    if (!version) return
    await withDeadline(api.custom.patchNamespacedCustomObject(
      {
        group: FLUX_SOURCE_GROUP, version, namespace: source.namespace, plural: FLUX_SOURCE_PLURALS[source.kind], name: source.name,
        body: { metadata: { annotations: { [FLUX_RECONCILE_ANNOTATION]: now.toISOString() } } }, fieldManager: FIELD_MANAGER,
      },
      MERGE_PATCH,
    ))
  } catch {
    // The object's own reconcile still runs, with the source's last artifact.
  }
}

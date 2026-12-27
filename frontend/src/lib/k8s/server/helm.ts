// Helm releases read from their release secrets, with the guarded client and
// per-call deadline of the other cluster reads. Lists ask for the secrets'
// metadata only (PartialObjectMetadataList): the release JSON, 10 KB to 1 MB
// a revision, is read one secret at a time and only for the revisions not
// summarised yet. A summary is kept by resourceVersion: a revision secret
// only ever changes its status, which bumps it.

import { CoreV1Api, setHeaderOptions } from '@kubernetes/client-node'
import { stringify } from 'yaml'
import type { K8sErrorCode } from './errors'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import {
  HELM_OWNER_SELECTOR, HELM_SECRET_TYPE, RELEASE_SECRET_CAP, DECODE_PER_CALL,
  revisionMetaOf, groupRevisions, decodeRelease, summaryOf, releaseSecretName, ReleaseTooLarge,
  type RevisionMeta, type RevisionSummary, type HelmStatus,
} from '../helm/release'
import { coalesceValues } from '../helm/values'
import { redactValues, redactManifest, redactNotes } from '../helm/redact'
import { manifestFits } from '../helm/manifestDocs'
import { clusterName, openAnswer } from './answerBudget'

const PER_CALL_TIMEOUT_MS = 10_000
const DECODE_CONCURRENCY = 4
const SUMMARY_CACHE_MAX = 5_000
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

const summaries = new Map<string, RevisionSummary>()

function summaryKey(clusterId: string, m: RevisionMeta): string {
  return `${clusterId}/${m.namespace}/${m.secretName}/${m.resourceVersion}`
}

function remember(key: string, s: RevisionSummary): void {
  if (summaries.size >= SUMMARY_CACHE_MAX) {
    const oldest = summaries.keys().next().value
    if (oldest !== undefined) summaries.delete(oldest)
  }
  summaries.set(key, s)
}

export function clearHelmCache(): void {
  summaries.clear()
}

function coreOf(input: BuildKubeClientInput): CoreV1Api | null {
  const built = buildKubeClient(input)
  return built.ok && built.makeApiClient ? built.makeApiClient(CoreV1Api) : null
}

/**
 * What `pick` takes of a release. The secret was counted as it came, but what it
 * decompresses to may be a thousand times larger: it is counted too, while it
 * is read, and a while more when a large part of it is served.
 */
async function readRelease<T>(core: CoreV1Api, server: string, namespace: string, secretName: string, pick: (rel: any) => T, served = false): Promise<T> {
  const secret: any = await withDeadline(core.readNamespacedSecret({ name: secretName, namespace }))
  const value = secret?.data?.release
  if (typeof value !== 'string') throw new Error('release secret without data')
  const answer = openAnswer(clusterName(server))
  try {
    const out = pick(decodeRelease(value, decoded => answer.add(decoded)))
    if (served) answer.read()
    return out
  } finally {
    answer.drop()
  }
}

/** Summaries of the given revisions, decoding at most `budget` uncached ones. */
async function summarise(core: CoreV1Api, { clusterId, server }: BuildKubeClientInput, metas: RevisionMeta[], budget: number): Promise<Map<RevisionMeta, RevisionSummary>> {
  const out = new Map<RevisionMeta, RevisionSummary>()
  const missing: RevisionMeta[] = []
  for (const m of metas) {
    const hit = summaries.get(summaryKey(clusterId, m))
    if (hit) out.set(m, hit)
    else if (missing.length < budget) missing.push(m)
  }
  for (let i = 0; i < missing.length; i += DECODE_CONCURRENCY) {
    await Promise.all(missing.slice(i, i + DECODE_CONCURRENCY).map(async (m) => {
      try {
        const s = await readRelease(core, server, m.namespace, m.secretName, rel => summaryOf(rel, m))
        remember(summaryKey(clusterId, m), s)
        out.set(m, s)
      } catch (e) {
        // An unreadable revision keeps the metadata-only line; one that will never be read is not tried again.
        if (!(e instanceof ReleaseTooLarge)) return
        const s = summaryOf(null, m)
        remember(summaryKey(clusterId, m), s)
        out.set(m, s)
      }
    }))
  }
  return out
}

type SecretMetaList = { items?: { metadata?: unknown }[]; metadata?: { _continue?: string } }

function metasOf(list: SecretMetaList): RevisionMeta[] {
  return (list.items ?? []).map(i => revisionMetaOf(i.metadata)).filter((m): m is RevisionMeta => m !== null)
}

export interface HelmReleaseRow extends Partial<RevisionSummary> {
  namespace: string
  name: string
  revision: number
  status: HelmStatus
  revisions: number
  /** The chart details are still to be read (beyond the per-call budget). */
  pending?: boolean
}

export interface HelmReleaseList {
  releases: HelmReleaseRow[]
  truncated: boolean
}

/** Every release of the cluster, its latest revision summarised. */
export async function listHelmReleases(input: BuildKubeClientInput): Promise<OpResult<HelmReleaseList>> {
  const core = coreOf(input)
  if (!core) return { ok: false, errorCode: 'config' }
  try {
    const list = (await withDeadline(core.listSecretForAllNamespaces(
      { labelSelector: HELM_OWNER_SELECTOR, fieldSelector: `type=${HELM_SECRET_TYPE}`, limit: RELEASE_SECRET_CAP },
      METADATA_ONLY,
    ))) as SecretMetaList
    const grouped = groupRevisions(metasOf(list))
    const latest = [...grouped.values()].map(revs => revs[0])
    const known = await summarise(core, input, latest, DECODE_PER_CALL)
    const releases: HelmReleaseRow[] = [...grouped.values()].map((revs) => {
      const m = revs[0]
      const s = known.get(m)
      return {
        ...(s ?? {}),
        namespace: m.namespace,
        name: m.release,
        revision: m.revision,
        status: s?.status ?? m.status,
        revisions: revs.length,
        ...(s ? {} : { pending: true, ...(m.createdAt ? { updatedAt: m.createdAt } : {}) }),
      }
    })
    releases.sort((a, b) => a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name))
    return { ok: true, value: { releases, truncated: !!list.metadata?._continue } }
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
}

async function listReleaseMetas(core: CoreV1Api, namespace: string, release: string): Promise<RevisionMeta[]> {
  const list = (await withDeadline(core.listNamespacedSecret(
    { namespace, labelSelector: `${HELM_OWNER_SELECTOR},name=${release}`, fieldSelector: `type=${HELM_SECRET_TYPE}`, limit: RELEASE_SECRET_CAP },
    METADATA_ONLY,
  ))) as SecretMetaList
  return groupRevisions(metasOf(list)).get(`${namespace}/${release}`) ?? []
}

/** The revision numbers of a release, newest first (metadata only): an action checks its target before it starts. */
export async function getHelmRevisionNumbers(input: BuildKubeClientInput, namespace: string, release: string): Promise<OpResult<number[]>> {
  const core = coreOf(input)
  if (!core) return { ok: false, errorCode: 'config' }
  try {
    return { ok: true, value: (await listReleaseMetas(core, namespace, release)).map(m => m.revision) }
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
}

/** Revisions of one release, newest first. */
export async function getHelmHistory(input: BuildKubeClientInput, namespace: string, release: string): Promise<OpResult<{ revisions: RevisionSummary[]; fluxOwner?: string }>> {
  const core = coreOf(input)
  if (!core) return { ok: false, errorCode: 'config' }
  try {
    const metas = await listReleaseMetas(core, namespace, release)
    if (!metas.length) return { ok: false, errorCode: 'not_found' }
    const known = await summarise(core, input, metas, DECODE_PER_CALL)
    const revisions = metas.map(m => known.get(m) ?? { revision: m.revision, status: m.status, ...(m.createdAt ? { updatedAt: m.createdAt } : {}) })
    const fluxOwner = metas[0].fluxOwner
    return { ok: true, value: { revisions, ...(fluxOwner ? { fluxOwner } : {}) } }
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
}

export interface HelmRevisionDetail extends RevisionSummary {
  namespace: string
  name: string
  notes: string
  /** User-supplied values, as YAML. */
  values: string
  /** Chart defaults merged with the user-supplied values, as YAML. */
  computedValues: string
  /** null when the manifest could not be parsed, hence not masked. */
  manifest: string | null
  hooks: { name: string; kind: string; events: string[] }[]
}

function toYaml(v: unknown): string {
  const obj = v && typeof v === 'object' && Object.keys(v).length ? v : null
  return obj ? stringify(obj, { lineWidth: 0 }) : ''
}

/** A release that cannot be read is not a cluster that does not answer. */
function releaseError(e: unknown): K8sErrorCode {
  return e instanceof SyntaxError || e instanceof ReleaseTooLarge ? 'config' : classifyK8sError(e)
}

/** What the page shows of a revision; null when the secret holds another release. */
function detailOf(rel: any, namespace: string, release: string, revision: number): HelmRevisionDetail | null {
  if (rel?.name !== release || rel?.namespace !== namespace) return null
  const found = new Set<string>()
  const values = redactValues(rel.config ?? {}, found)
  const computed = redactValues(coalesceValues(rel.chart?.values, rel.config), found)
  const hooks = (Array.isArray(rel.hooks) ? rel.hooks : []).slice(0, 100).map((h: any) => ({
    name: String(h?.name ?? ''), kind: String(h?.kind ?? ''), events: Array.isArray(h?.events) ? h.events.map(String) : [],
  }))
  return {
    ...summaryOf(rel, { revision, status: 'unknown' }),
    namespace,
    name: release,
    notes: redactNotes(String(rel.info?.notes ?? ''), found),
    values: toYaml(values),
    computedValues: toYaml(computed),
    manifest: redactManifest(String(rel.manifest ?? ''), found),
    hooks,
  }
}

/** One revision in full: notes, values, manifest, with secrets masked. */
export async function getHelmRevision(input: BuildKubeClientInput, namespace: string, release: string, revision: number): Promise<OpResult<HelmRevisionDetail>> {
  const core = coreOf(input)
  if (!core) return { ok: false, errorCode: 'config' }
  try {
    const value = await readRelease(core, input.server, namespace, releaseSecretName(release, revision), rel => detailOf(rel, namespace, release, revision), true)
    return value ? { ok: true, value } : { ok: false, errorCode: 'not_found' }
  } catch (e) {
    return { ok: false, errorCode: releaseError(e) }
  }
}

/** What `pick` takes of the newest revision of a release. */
async function readLatest<T>(input: BuildKubeClientInput, namespace: string, release: string, pick: (rel: any) => T): Promise<OpResult<T>> {
  const core = coreOf(input)
  if (!core) return { ok: false, errorCode: 'config' }
  try {
    const metas = await listReleaseMetas(core, namespace, release)
    if (!metas.length) return { ok: false, errorCode: 'not_found' }
    return await readRelease<OpResult<T>>(core, input.server, namespace, metas[0].secretName, rel =>
      rel?.name === release && rel?.namespace === namespace ? { ok: true, value: pick(rel) } : { ok: false, errorCode: 'not_found' })
  } catch (e) {
    return { ok: false, errorCode: releaseError(e) }
  }
}

function configOf(rel: any): Record<string, unknown> {
  const config = rel.config
  return config && typeof config === 'object' && !Array.isArray(config) ? (config as Record<string, unknown>) : {}
}

/**
 * SERVER ONLY, never served nor logged: the newest revision, in one read. The
 * real user-supplied values (an upgrade puts them back in place of the masks
 * the browser saw; the source route masks them before serving) and the name
 * of the chart it runs ('' when the revision names none): an upgrade keeps
 * the same chart, and a recorded source counts only for that chart.
 */
export function getHelmReleaseCurrent(input: BuildKubeClientInput, namespace: string, release: string): Promise<OpResult<{ config: Record<string, unknown>; chartName: string }>> {
  return readLatest(input, namespace, release, (rel) => {
    const name = rel.chart?.metadata?.name
    return { config: configOf(rel), chartName: typeof name === 'string' ? name : '' }
  })
}

/** SERVER ONLY: the rendered manifest of the newest revision, unmasked (object names are read from it). */
export function getHelmReleaseManifest(input: BuildKubeClientInput, namespace: string, release: string): Promise<OpResult<string>> {
  return readLatest(input, namespace, release, (rel) => {
    const manifest = String(rel.manifest ?? '')
    if (!manifestFits(manifest)) throw new ReleaseTooLarge()
    return manifest
  })
}

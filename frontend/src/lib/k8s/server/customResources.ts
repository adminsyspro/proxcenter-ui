// Custom resources in the explorer: the CRDs of a cluster, the objects of one,
// and one object's detail. A custom kind travels as "cr:<group>/<version>/<plural>"
// in the explorer and the resources route. Same guarded client and per-call
// deadline as the other cluster reads.

import { ApiextensionsV1Api, CustomObjectsApi } from '@kubernetes/client-node'
import type { DetailSection, ResourceDetail, ResourceListItem } from '../types'
import type { K8sErrorCode } from './errors'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { base } from './listItemBase'
import { buildDetailBase, kvSection, row, tableSection } from './detail'
import { sanitizeToYaml } from './sanitize'
import { redactCustomObject } from '../helm/redact'

const PER_CALL_TIMEOUT_MS = 10_000
/** CRDs and the objects of one are read up to this many. */
export const CUSTOM_LIST_CAP = 500
/** CRD definitions carry their whole schema: read once a minute per cluster at most. */
const CRD_CACHE_MS = 60_000
/** Columns a CRD declares, beyond which the table would not fit. */
const MAX_COLUMNS = 6

type OpResult<T> = { ok: boolean; errorCode?: K8sErrorCode; value?: T }

export interface CrdColumn { name: string; type: string; jsonPath: string }
export interface CrdInfo {
  /** "<plural>.<group>", the CRD's own name. */
  name: string
  group: string
  /** The version the explorer reads: the storage one, else the first served. */
  version: string
  kind: string
  plural: string
  scope: 'namespaced' | 'cluster'
  columns: CrdColumn[]
}

function withDeadline<T>(p: Promise<T>, ms = PER_CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${ms}ms deadline`)), ms)
    void p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

// The three parts go into the path of an API call. A DNS label never is "."
// or "..", so none of them can move in that path (`cr:../api/v1` used to
// read `/api/v1/<name>`: every Secret of the cluster, unmasked).
const LABEL_CHARS = /^[a-z0-9-]{1,63}$/
/** A DNS label: lowercase letters, digits and dashes, never a dash first or last. Read without backtracking. */
const isDnsLabel = (s: string): boolean => LABEL_CHARS.test(s) && !s.startsWith('-') && !s.endsWith('-')
const NAME_CHARS = /^[A-Za-z0-9._:-]{1,253}$/
const ALNUM = /^[A-Za-z0-9]$/
/** The name of an object or a namespace: never a path segment that moves ("." or ".."), never a separator. */
const isObjectName = (s: string): boolean => NAME_CHARS.test(s) && ALNUM.test(s[0]) && ALNUM.test(s[s.length - 1])
const VERSION = /^[a-z0-9]{1,63}$/

/** "cr:<group>/<version>/<plural>" back to its parts; null for anything else. */
export function parseCustomKind(kind: string): { group: string; version: string; plural: string } | null {
  if (!kind.startsWith('cr:')) return null
  const parts = kind.slice('cr:'.length).split('/')
  if (parts.length !== 3) return null
  const [group, version, plural] = parts
  // A group is a DNS name of two labels at least (cert-manager.io); the core API has none and is not read here.
  const labels = group.split('.')
  if (labels.length < 2 || !labels.every(isDnsLabel) || !VERSION.test(version) || !isDnsLabel(plural)) return null
  return { group, version, plural }
}

export const customKind = (c: { group: string; version: string; plural: string }) => `cr:${c.group}/${c.version}/${c.plural}`

/** A CRD as the explorer reads it, from its definition. */
export function crdInfo(crd: any): CrdInfo | null {
  const spec = crd?.spec
  const versions: any[] = (spec?.versions ?? []).filter((v: any) => v?.served !== false)
  const version = versions.find(v => v?.storage) ?? versions[0]
  if (!spec?.group || !spec?.names?.plural || !version?.name) return null
  return {
    name: String(crd?.metadata?.name ?? `${spec.names.plural}.${spec.group}`),
    group: spec.group,
    version: version.name,
    kind: spec.names.kind ?? '',
    plural: spec.names.plural,
    scope: spec.scope === 'Cluster' ? 'cluster' : 'namespaced',
    columns: (version.additionalPrinterColumns ?? [])
      .filter((c: any) => c?.jsonPath && c?.name && c.name !== 'Age' && !(c.priority > 0))
      .slice(0, MAX_COLUMNS)
      .map((c: any) => ({ name: String(c.name), type: String(c.type ?? 'string'), jsonPath: String(c.jsonPath) })),
  }
}

const crdCache = new Map<string, { at: number; value: { crds: CrdInfo[]; truncated: boolean } }>()

/** Test seam: forget the cached CRD lists. */
export function clearCrdCache(): void { crdCache.clear() }

/** The CRDs of a cluster, sorted by group then kind. */
export async function listCrds(input: BuildKubeClientInput): Promise<OpResult<{ crds: CrdInfo[]; truncated: boolean }>> {
  const key = `${input.clusterId}:${input.credentialVersion}`
  const hit = crdCache.get(key)
  if (hit && Date.now() - hit.at < CRD_CACHE_MS) return { ok: true, value: hit.value }
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  try {
    const list = await withDeadline(built.makeApiClient(ApiextensionsV1Api).listCustomResourceDefinition({ limit: CUSTOM_LIST_CAP }))
    const crds = (list.items ?? []).map(crdInfo).filter((c): c is CrdInfo => c !== null)
      .sort((a, b) => a.group.localeCompare(b.group) || a.kind.localeCompare(b.kind))
    const value = { crds, truncated: !!list.metadata?._continue }
    crdCache.set(key, { at: Date.now(), value })
    return { ok: true, value }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

/**
 * The steps of a JSONPath: ".field" (a dot then characters other than ".", "[" and "]")
 * and "[...]" (up to the next "]"). Anything else is skipped. Read in one pass.
 */
function pathTokens(p: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < p.length) {
    if (p[i] === '[') {
      const end = p.indexOf(']', i + 1)
      if (end > i) { out.push(p.slice(i, end + 1)); i = end + 1 } else i++
    } else if (p[i] === '.') {
      let j = i + 1
      while (j < p.length && p[j] !== '.' && p[j] !== '[' && p[j] !== ']') j++
      if (j > i + 1) out.push(p.slice(i, j))
      i = j
    } else i++
  }
  return out
}

/**
 * A printer column's JSONPath on an object: dotted fields, [n], [*] and
 * [?(@.field=="value")] filters, as CRDs use them. Several values join with ",".
 */
export function evalJsonPath(obj: unknown, path: string): string {
  const p = path.trim().replace(/^\{|\}$/g, '').replace(/^\$/, '')
  const tokens = pathTokens(p)
  let current: unknown[] = [obj]
  for (const tok of tokens) {
    const next: unknown[] = []
    for (const v of current) {
      if (v === null || v === undefined) continue
      if (tok.startsWith('.')) {
        const field = tok.slice(1)
        if (typeof v === 'object' && field in (v as object)) next.push((v as Record<string, unknown>)[field])
        continue
      }
      const inner = tok.slice(1, -1).trim()
      if (!Array.isArray(v)) continue
      if (inner === '*') { next.push(...v); continue }
      if (/^-?\d+$/.test(inner)) {
        const i = Number(inner)
        const item = i < 0 ? v[v.length + i] : v[i]
        if (item !== undefined) next.push(item)
        continue
      }
      const f = /^\?\(@\.([\w.-]+)\s*==\s*["']([^"']*)["']\)$/.exec(inner)
      if (f) next.push(...v.filter(x => x && typeof x === 'object' && String((x as Record<string, unknown>)[f[1]]) === f[2]))
    }
    current = next
  }
  return current
    .filter(v => v !== undefined && v !== null)
    .map(v => {
      // A list of plain values reads as "a, b"; anything deeper stays JSON.
      if (Array.isArray(v) && v.every(x => x === null || typeof x !== 'object')) return v.join(', ')
      return typeof v === 'object' ? JSON.stringify(v) : String(v)
    })
    .join(',')
}

/** Kinds counted at once when the view opens. */
const COUNT_CONCURRENCY = 10
const countCache = new Map<string, { at: number; value: Record<string, number | null> }>()

/** Test seam: forget the cached counts. */
export function clearCountCache(): void { countCache.clear() }

/**
 * How many objects each CRD has (in a namespace for namespaced kinds), from
 * one list of one object per kind: Kubernetes gives the remaining count with
 * it. null when a kind cannot be read. Cached a minute, like the CRDs.
 */
export async function countCustomObjects(input: BuildKubeClientInput, crds: CrdInfo[], namespace?: string): Promise<Record<string, number | null>> {
  const key = `${input.clusterId}:${input.credentialVersion}:${namespace ?? ''}`
  const hit = countCache.get(key)
  if (hit && Date.now() - hit.at < CRD_CACHE_MS) return hit.value
  const built = buildKubeClient(input)
  const counts: Record<string, number | null> = {}
  if (!built.ok || !built.makeApiClient) return Object.fromEntries(crds.map(c => [c.name, null]))
  const api = built.makeApiClient(CustomObjectsApi)
  const queue = [...crds]
  const worker = async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      const q = { group: c.group, version: c.version, plural: c.plural, limit: 1 }
      try {
        const list = await withDeadline<any>(c.scope === 'namespaced' && namespace ? api.listNamespacedCustomObject({ ...q, namespace }) : api.listClusterCustomObject(q))
        const items = (list?.items ?? []).length
        const rest = Number(list?.metadata?.remainingItemCount ?? 0)
        counts[c.name] = items + (Number.isFinite(rest) ? rest : 0)
      } catch {
        counts[c.name] = null
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(COUNT_CONCURRENCY, crds.length) }, worker))
  countCache.set(key, { at: Date.now(), value: counts })
  return counts
}

/** The summary key of a CRD's n-th column. */
export const columnKey = (i: number) => `col${i}`

function projectCustom(kind: string, crd: CrdInfo | undefined, obj: any): ResourceListItem {
  const it = base(kind, obj)
  for (const [i, c] of (crd?.columns ?? []).entries()) it.summary[columnKey(i)] = evalJsonPath(obj, c.jsonPath)
  return it
}

function crdOf(crds: CrdInfo[] | undefined, ref: { group: string; plural: string }): CrdInfo | undefined {
  return crds?.find(c => c.group === ref.group && c.plural === ref.plural)
}

/** The objects of a custom kind, with the CRD's columns, in a namespace or all of them. */
export async function listCustomObjects(input: BuildKubeClientInput, kind: string, namespace?: string): Promise<OpResult<{ items: ResourceListItem[]; truncated: boolean }>> {
  const ref = parseCustomKind(kind)
  if (!ref) return { ok: false, errorCode: 'not_found' }
  const crds = await listCrds(input)
  if (!crds.ok) return { ok: false, errorCode: crds.errorCode }
  const crd = crdOf(crds.value?.crds, ref)
  if (!crd) return { ok: false, errorCode: 'not_found' }
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  const api = built.makeApiClient(CustomObjectsApi)
  const q = { group: ref.group, version: ref.version, plural: ref.plural, limit: CUSTOM_LIST_CAP }
  try {
    const list = await withDeadline<any>(crd.scope === 'namespaced' && namespace
      ? api.listNamespacedCustomObject({ ...q, namespace })
      : api.listClusterCustomObject(q))
    const items = ((list?.items ?? []) as any[]).map(o => projectCustom(kind, crd, o))
      .sort((a, b) => (a.namespace ?? '').localeCompare(b.namespace ?? '') || a.name.localeCompare(b.name))
    return { ok: true, value: { items, truncated: !!list?.metadata?.continue } }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

/** One custom object: its kind and version, its conditions, its CRD's columns, the YAML. */
export async function getCustomObject(input: BuildKubeClientInput, kind: string, namespace: string | undefined, name: string): Promise<OpResult<ResourceDetail>> {
  const ref = parseCustomKind(kind)
  if (!ref) return { ok: false, errorCode: 'not_found' }
  if (!isObjectName(name) || (namespace !== undefined && !isObjectName(namespace))) return { ok: false, errorCode: 'not_found' }
  const crds = await listCrds(input)
  if (!crds.ok) return { ok: false, errorCode: crds.errorCode }
  // Only a kind a CRD of this cluster defines is read, as its list already is.
  const crd = crdOf(crds.value?.crds, ref)
  if (!crd) return { ok: false, errorCode: 'not_found' }
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  const api = built.makeApiClient(CustomObjectsApi)
  try {
    const obj = await withDeadline<any>(namespace
      ? api.getNamespacedCustomObject({ group: ref.group, version: ref.version, plural: ref.plural, namespace, name })
      : api.getClusterCustomObject({ group: ref.group, version: ref.version, plural: ref.plural, name }))
    const detail = buildDetailBase(kind, obj)
    detail.summary = projectCustom(kind, crd, obj).summary
    const sections: DetailSection[] = [kvSection('info',
      row('Kind', String(obj?.kind ?? crd?.kind ?? '')),
      row('API version', String(obj?.apiVersion ?? `${ref.group}/${ref.version}`)),
      ...(crd?.columns ?? []).map((c, i) => row(c.name, detail.summary[columnKey(i)] ?? '')),
    )]
    const conditions = tableSection('conditions', ['type', 'status', 'reason', 'message'],
      ((obj?.status?.conditions ?? []) as any[]).map(c => [String(c?.type ?? ''), String(c?.status ?? ''), String(c?.reason ?? ''), String(c?.message ?? '')]))
    if (conditions) sections.push(conditions)
    detail.sections = sections
    // Values and credentials a custom object carries (HelmChart valuesContent, a
    // HelmRelease's values...) masked as a release's are: k8s.view reads this.
    detail.yaml = sanitizeToYaml(redactCustomObject(obj))
    return { ok: true, value: detail }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

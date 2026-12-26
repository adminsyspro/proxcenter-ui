import { gunzipSync } from 'node:zlib'
import { valueCounter } from '../server/jsonValues'

// Helm keeps each revision of a release in a Secret of type helm.sh/release.v1
// named sh.helm.release.v1.<release>.v<revision>, labelled owner=helm,
// name=<release>, status=<status>, version=<revision>. Its data.release is
// the release JSON, gzipped and base64-encoded by Helm, then base64-encoded
// again as every Secret value.

export const HELM_SECRET_TYPE = 'helm.sh/release.v1'
export const HELM_OWNER_SELECTOR = 'owner=helm'
/** Release secrets read in one list. */
export const RELEASE_SECRET_CAP = 500
/** Uncached revisions decoded by one call; the rest come with the next refresh. */
export const DECODE_PER_CALL = 50
/** A decoded release never grows past this (a release secret is 1 MiB at most). */
export const MAX_DECODED_BYTES = 32 * 1024 * 1024
/**
 * Nor holds more values than this: the templates, the files and the manifest
 * are one text each, only the values and the metadata of the chart count.
 */
export const MAX_RELEASE_VALUES = 200_000

/** A release no chart makes: it is not read. */
export class ReleaseTooLarge extends Error {
  constructor() {
    super('the Helm release holds too many values')
  }
}

export const HELM_STATUSES = [
  'deployed', 'failed', 'superseded', 'uninstalled', 'uninstalling', 'pending-install', 'pending-upgrade', 'pending-rollback', 'unknown',
] as const
export type HelmStatus = (typeof HELM_STATUSES)[number]

const RELEASE_NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/
const NAMESPACE_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/

export function isReleaseName(s: unknown): s is string {
  return typeof s === 'string' && s.length <= 53 && RELEASE_NAME_RE.test(s)
}

export function isNamespace(s: unknown): s is string {
  return typeof s === 'string' && s.length <= 63 && NAMESPACE_RE.test(s)
}

export function releaseSecretName(release: string, revision: number): string {
  return `sh.helm.release.v1.${release}.v${revision}`
}

export function asStatus(s: unknown): HelmStatus {
  return (HELM_STATUSES as readonly string[]).includes(s as string) ? (s as HelmStatus) : 'unknown'
}

/** One revision as its secret's metadata tells it. */
export interface RevisionMeta {
  namespace: string
  release: string
  revision: number
  status: HelmStatus
  secretName: string
  resourceVersion: string
  createdAt?: string
  /** The Flux HelmRelease that carries the release, from the secret's label. */
  fluxOwner?: string
}

export const FLUX_OWNER_LABEL = 'helm.toolkit.fluxcd.io/name'

/** The revision a release secret holds, or null when the secret is not one. */
export function revisionMetaOf(meta: any): RevisionMeta | null {
  const labels = meta?.labels ?? {}
  const revision = Number(labels.version)
  if (labels.owner !== 'helm' || !isReleaseName(labels.name) || !Number.isInteger(revision) || revision < 1) return null
  if (!meta?.name || !meta?.namespace) return null
  const created = meta.creationTimestamp
  return {
    namespace: meta.namespace,
    release: labels.name,
    revision,
    status: asStatus(labels.status),
    secretName: meta.name,
    resourceVersion: String(meta.resourceVersion ?? ''),
    ...(created ? { createdAt: created instanceof Date ? created.toISOString() : String(created) } : {}),
    ...(typeof labels[FLUX_OWNER_LABEL] === 'string' && labels[FLUX_OWNER_LABEL] ? { fluxOwner: labels[FLUX_OWNER_LABEL] } : {}),
  }
}

/** Revisions grouped by release (namespace/name), each list newest first. */
export function groupRevisions(metas: RevisionMeta[]): Map<string, RevisionMeta[]> {
  const out = new Map<string, RevisionMeta[]>()
  for (const m of metas) {
    const key = `${m.namespace}/${m.release}`
    const list = out.get(key) ?? []
    list.push(m)
    out.set(key, list)
  }
  for (const list of out.values()) list.sort((a, b) => b.revision - a.revision)
  return out
}

/**
 * The release JSON of a secret's data.release (as the API returns it, base64).
 * `counted` is given what it decompressed before it is read, and may refuse it.
 */
export function decodeRelease(secretValue: string, counted?: (decoded: Uint8Array) => void): any {
  const helmEncoded = Buffer.from(secretValue, 'base64').toString('utf8')
  let raw = Buffer.from(helmEncoded, 'base64')
  if (raw.length > 2 && raw[0] === 0x1f && raw[1] === 0x8b) raw = gunzipSync(raw, { maxOutputLength: MAX_DECODED_BYTES })
  if (valueCounter()(raw) > MAX_RELEASE_VALUES) throw new ReleaseTooLarge()
  counted?.(raw)
  return JSON.parse(raw.toString('utf8'))
}

/** What the list and the history show of a revision. */
export interface RevisionSummary {
  revision: number
  status: HelmStatus
  chart?: string
  chartVersion?: string
  appVersion?: string
  description?: string
  updatedAt?: string
}

/** The start of a text, as a copy: a slice would keep the whole of it in memory. */
function short(v: unknown, max = 256): string {
  return Buffer.from(String(v).slice(0, max)).toString()
}

export function summaryOf(rel: any, meta: Pick<RevisionMeta, 'revision' | 'status' | 'createdAt'>): RevisionSummary {
  const md = rel?.chart?.metadata ?? {}
  const info = rel?.info ?? {}
  const updatedAt = info.last_deployed || info.first_deployed || meta.createdAt
  return {
    revision: meta.revision,
    status: asStatus(info.status ?? meta.status),
    ...(md.name ? { chart: short(md.name) } : {}),
    ...(md.version ? { chartVersion: short(md.version) } : {}),
    ...(md.appVersion ? { appVersion: short(md.appVersion) } : {}),
    ...(info.description ? { description: short(info.description, 1000) } : {}),
    ...(updatedAt ? { updatedAt: short(updatedAt) } : {}),
  }
}

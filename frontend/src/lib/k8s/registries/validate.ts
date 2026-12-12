import { httpsUrl, RegistryError } from './http'
import { normalizeHost, trimTrailingSlashes } from './imageRef'
import { KIND_DEFAULTS, NAMESPACED_KINDS, REGISTRY_KINDS, type RegistryKind } from './types'

// The fields of the registry dialog, checked and normalised. A field the kind
// does not use is dropped; the hosted kinds get their fixed endpoints.

export type RegistryInputError =
  | 'invalid_name'
  | 'invalid_kind'
  | 'invalid_url'
  | 'invalid_host'
  | 'invalid_namespace'
  | 'secret_required'
  | 'invalid_ca'
  | 'invalid_credentials'

export interface RegistryInput {
  name: string
  kind: RegistryKind
  apiUrl: string
  registryHost: string
  namespace: string | null
  username: string | null
  /** undefined keeps the stored secret on an update; null clears it. */
  secret: string | null | undefined
  /** undefined keeps the stored CA on an update (`keepCa: true`). */
  caDataPem: string | null | undefined
  insecureSkipTlsVerify: boolean
}

const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/
const SIMPLE_NS = /^[a-z0-9][a-z0-9._-]{0,254}$/
const GITLAB_NS = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function urlField(raw: string): string | null {
  try {
    const u = httpsUrl(raw)
    return `${u.origin}${trimTrailingSlashes(u.pathname)}`
  } catch (e) {
    if (e instanceof RegistryError) return null
    throw e
  }
}

function endpoints(kind: RegistryKind, body: Record<string, unknown>): { apiUrl: string; registryHost: string } | RegistryInputError {
  const fixed = KIND_DEFAULTS[kind]
  if (fixed) return fixed
  const apiUrl = urlField(str(body.apiUrl))
  if (!apiUrl) return 'invalid_url'
  const host = kind === 'gitlab' ? normalizeHost(str(body.registryHost)) : new URL(apiUrl).host
  if (!HOST.test(host)) return 'invalid_host'
  return { apiUrl, registryHost: host }
}

function namespaceField(kind: RegistryKind, raw: string): string | null | RegistryInputError {
  if (!NAMESPACED_KINDS.has(kind)) return null
  if (kind === 'gitlab') return GITLAB_NS.test(raw) && raw.length <= 255 ? raw : 'invalid_namespace'
  const ns = raw.toLowerCase()
  return SIMPLE_NS.test(ns) ? ns : 'invalid_namespace'
}

type Parsed<T> = { ok: true; value: T; error?: undefined } | { ok: false; error: RegistryInputError; value?: undefined }
type Opts = { update?: boolean; hadSecret?: boolean }

/** User and secret: an empty secret keeps the stored one on an update, `clearSecret` removes it. */
function credentials(b: Record<string, unknown>, kind: RegistryKind, opts: Opts): Parsed<{ username: string | null; secret: string | null | undefined }> {
  const username = str(b.username) || null
  let secret: string | null | undefined
  if (typeof b.secret === 'string' && b.secret !== '') secret = b.secret
  else if (b.clearSecret === true) secret = null
  else secret = opts.update ? undefined : null
  if ((username && username.length > 255) || (secret && secret.length > 4096)) return { ok: false, error: 'invalid_credentials' }
  const willHaveSecret = secret === undefined ? !!opts.hadSecret : !!secret
  if (kind === 'ghcr' && !willHaveSecret) return { ok: false, error: 'secret_required' }
  return { ok: true, value: { username, secret } }
}

/** CA and TLS verification, for the self-hosted kinds only; `keepCa` keeps the stored CA on an update. */
function tlsFields(b: Record<string, unknown>, kind: RegistryKind, opts: Opts): Parsed<{ caDataPem: string | null | undefined; insecureSkipTlsVerify: boolean }> {
  if (KIND_DEFAULTS[kind]) return { ok: true, value: { caDataPem: null, insecureSkipTlsVerify: false } }
  const ca = str(b.caDataPem)
  if (ca && !(ca.includes('-----BEGIN CERTIFICATE-----') && ca.includes('-----END CERTIFICATE-----'))) return { ok: false, error: 'invalid_ca' }
  const keep = !ca && opts.update && b.keepCa === true
  return { ok: true, value: { caDataPem: keep ? undefined : ca || null, insecureSkipTlsVerify: b.insecureSkipTlsVerify === true } }
}

/**
 * `update` keeps the stored secret when none is sent; `hadSecret` says whether
 * one is stored (a GHCR registry cannot list without a token).
 */
export function parseRegistryInput(body: unknown, opts: Opts = {}): Parsed<RegistryInput> {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const name = str(b.name)
  if (!name || name.length > 64) return { ok: false, error: 'invalid_name' }
  const kind = str(b.kind) as RegistryKind
  if (!REGISTRY_KINDS.includes(kind)) return { ok: false, error: 'invalid_kind' }
  const ep = endpoints(kind, b)
  if (typeof ep === 'string') return { ok: false, error: ep }
  const namespace = namespaceField(kind, str(b.namespace))
  if (namespace === 'invalid_namespace') return { ok: false, error: namespace }
  const cred = credentials(b, kind, opts)
  if (!cred.ok) return { ok: false, error: cred.error }
  const tls = tlsFields(b, kind, opts)
  if (!tls.ok) return { ok: false, error: tls.error }
  return { ok: true, value: { name, kind, ...ep, namespace, ...cred.value, ...tls.value } }
}

// Pure helpers of the Registries tab: kind icons, form to request body, error
// codes to message keys, the uses of a repository.

import type { RegistryKind, RegistryPublic, RepoItem } from '@/lib/k8s/registries/types'
import { KIND_DEFAULTS, NAMESPACED_KINDS } from '@/lib/k8s/registries/types'
import type { ImageUse } from '@/lib/k8s/registries/usage'

export const KIND_ORDER: RegistryKind[] = ['harbor', 'gitlab', 'ghcr', 'dockerhub', 'generic']

/** Logo of a kind: coloured brand marks, monochrome ones follow the text colour. */
export const KIND_ICON: Record<RegistryKind, string> = {
  dockerhub: 'logos-docker-icon',
  gitlab: 'logos-gitlab-icon',
  ghcr: 'simple-icons-github',
  harbor: 'simple-icons-harbor',
  generic: 'simple-icons-opencontainersinitiative',
}

export type RegistryForm = {
  name: string
  kind: RegistryKind
  apiUrl: string
  registryHost: string
  namespace: string
  username: string
  secret: string
  clearSecret: boolean
  caDataPem: string
  insecureSkipTlsVerify: boolean
}

export const EMPTY_FORM: RegistryForm = {
  name: '', kind: 'harbor', apiUrl: '', registryHost: '', namespace: '', username: '', secret: '', clearSecret: false, caDataPem: '', insecureSkipTlsVerify: false,
}

export function formOf(r: RegistryPublic): RegistryForm {
  return {
    name: r.name,
    kind: r.kind,
    apiUrl: KIND_DEFAULTS[r.kind] ? '' : r.apiUrl,
    registryHost: r.kind === 'gitlab' ? r.registryHost : '',
    namespace: r.namespace ?? '',
    username: r.username ?? '',
    secret: '',
    clearSecret: false,
    // A stored CA is never served back: leaving the field empty keeps it out of the request.
    caDataPem: '',
    insecureSkipTlsVerify: r.insecureSkipTlsVerify,
  }
}

/** Which fields the dialog shows for a kind. */
export function fieldsOf(kind: RegistryKind) {
  const selfHosted = !KIND_DEFAULTS[kind]
  return { apiUrl: selfHosted, registryHost: kind === 'gitlab', namespace: NAMESPACED_KINDS.has(kind), tls: selfHosted }
}

/**
 * The request body. On an edit an empty secret keeps the stored one, and an
 * empty CA keeps the stored one only when the registry had one.
 */
export function bodyOf(form: RegistryForm, editing?: RegistryPublic | null): Record<string, unknown> {
  const f = fieldsOf(form.kind)
  const body: Record<string, unknown> = { name: form.name.trim(), kind: form.kind, username: form.username.trim() }
  if (f.apiUrl) body.apiUrl = form.apiUrl.trim()
  if (f.registryHost) body.registryHost = form.registryHost.trim()
  if (f.namespace) body.namespace = form.namespace.trim()
  if (f.tls) {
    body.insecureSkipTlsVerify = form.insecureSkipTlsVerify
    if (form.caDataPem.trim()) body.caDataPem = form.caDataPem.trim()
    else if (editing?.hasCa) body.keepCa = true
  }
  if (form.secret) body.secret = form.secret
  else if (form.clearSecret) body.clearSecret = true
  return body
}

/** Every field the kind needs is filled. */
export function formReady(form: RegistryForm, editing?: RegistryPublic | null): boolean {
  const f = fieldsOf(form.kind)
  if (!form.name.trim()) return false
  if (f.apiUrl && !form.apiUrl.trim().startsWith('https://')) return false
  if (f.registryHost && !form.registryHost.trim()) return false
  if (f.namespace && !form.namespace.trim()) return false
  if (form.kind === 'ghcr' && !form.secret && (!editing?.hasSecret || form.clearSecret)) return false
  return true
}

const KNOWN_ERRORS = new Set([
  'invalid_name', 'invalid_kind', 'invalid_url', 'invalid_host', 'invalid_namespace', 'secret_required', 'invalid_ca', 'invalid_credentials',
  'name_taken', 'blocked', 'unreachable', 'timeout', 'tls', 'auth_failed', 'not_found', 'too_large', 'bad_response',
  'no_credentials', 'conflict', 'forbidden', 'config', 'invalid_service_account',
])

/** The message key of an error code, `generic` for anything else. */
export function errorKey(code: string | null | undefined): string {
  return code && KNOWN_ERRORS.has(code) ? code : 'generic'
}

/** A repository row: its uses across the clusters, and the clusters it runs on. */
export function usesOf(uses: Record<string, ImageUse[]> | null, repo: RepoItem): ImageUse[] {
  return uses?.[repo.name] ?? []
}

export function clusterCount(list: ImageUse[]): number {
  return new Set(list.map(u => u.clusterId)).size
}

/** A suggested secret name: the registry name as a DNS label, `-pull` added. */
/** A pull secret needs a user and a secret: a registry without them only lists its repositories. */
export function canWritePullSecret(r: Pick<RegistryPublic, 'hasSecret' | 'username'>): boolean {
  return r.hasSecret && !!r.username
}

export function suggestedSecretName(registryName: string): string {
  const words = registryName.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  const base = words.join('-').slice(0, 40)
  return `${base || 'registry'}-pull`
}

export function filterRepos(items: RepoItem[], q: string): RepoItem[] {
  const needle = q.trim().toLowerCase()
  return needle ? items.filter(r => r.name.includes(needle)) : items
}

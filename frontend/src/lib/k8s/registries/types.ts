export const REGISTRY_KINDS = ['generic', 'harbor', 'gitlab', 'ghcr', 'dockerhub'] as const
export type RegistryKind = (typeof REGISTRY_KINDS)[number]

/** A registry with its secret in clear, server side only. */
export interface RegistryConn {
  kind: RegistryKind
  apiUrl: string
  registryHost: string
  namespace?: string | null
  username?: string | null
  secret?: string | null
  caDataPem?: string | null
  insecureSkipTlsVerify?: boolean
}

/** A registry as the API serves it: never its secret. */
export interface RegistryPublic {
  id: string
  name: string
  kind: RegistryKind
  apiUrl: string
  registryHost: string
  namespace: string | null
  username: string | null
  hasSecret: boolean
  hasCa: boolean
  insecureSkipTlsVerify: boolean
  lastCheckAt: string | null
  lastCheckOk: boolean | null
  lastCheckError: string | null
  createdAt: string
}

export interface RepoItem {
  /** Path on the registry host, as an image reference names it (library/nginx, team/app). */
  name: string
  /** What the tags call needs (GitLab: project and repository ids); the name otherwise. */
  ref: string
  tagCount?: number
  updatedAt?: string
}

export interface TagItem {
  name: string
  digest?: string
  size?: number
  updatedAt?: string
}

export interface Listing<T> {
  items: T[]
  truncated: boolean
}

/** Caps of one listing: a registry is read page by page, up to these. */
export const MAX_REPOSITORIES = 1000
export const MAX_TAGS = 500
export const PAGE = 100

/** Fixed endpoints of the hosted registries. */
export const KIND_DEFAULTS: Partial<Record<RegistryKind, { apiUrl: string; registryHost: string }>> = {
  dockerhub: { apiUrl: 'https://hub.docker.com', registryHost: 'docker.io' },
  ghcr: { apiUrl: 'https://api.github.com', registryHost: 'ghcr.io' },
}

/** Kinds whose listing is scoped by a namespace (Docker Hub namespace, GHCR owner, GitLab group or project). */
export const NAMESPACED_KINDS: ReadonlySet<RegistryKind> = new Set(['dockerhub', 'ghcr', 'gitlab'])

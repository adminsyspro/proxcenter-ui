// Image references as Kubernetes pod specs carry them, normalised the way the
// container runtimes resolve them: no host means Docker Hub, and a Docker Hub
// image with no namespace lives under library/.

export const DOCKER_HUB = 'docker.io'
const DOCKER_HUB_ALIASES = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io', 'registry.hub.docker.com'])

export interface ImageRef {
  host: string
  repository: string
  tag?: string
  digest?: string
}

/** The string without its trailing slashes. */
export function trimTrailingSlashes(s: string): string {
  let end = s.length
  while (end > 0 && s[end - 1] === '/') end--
  return s.slice(0, end)
}

/** Lowercased host, Docker Hub aliases folded into docker.io, default ports kept as written. */
export function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase()
  for (const scheme of ['https://', 'http://']) if (h.startsWith(scheme)) h = h.slice(scheme.length)
  h = trimTrailingSlashes(h)
  return DOCKER_HUB_ALIASES.has(h) ? DOCKER_HUB : h
}

function looksLikeHost(part: string): boolean {
  return part.includes('.') || part.includes(':') || part === 'localhost'
}

/** Parses an image reference, or null when it is not one. */
export function parseImageRef(raw: string): ImageRef | null {
  const ref = (raw ?? '').trim()
  if (!ref || /\s/.test(ref)) return null
  let rest = ref
  let digest: string | undefined
  const at = rest.indexOf('@')
  if (at >= 0) {
    digest = rest.slice(at + 1)
    rest = rest.slice(0, at)
  }
  let tag: string | undefined
  const lastSlash = rest.lastIndexOf('/')
  const lastColon = rest.lastIndexOf(':')
  if (lastColon > lastSlash) {
    tag = rest.slice(lastColon + 1)
    rest = rest.slice(0, lastColon)
  }
  const parts = rest.split('/')
  let host = DOCKER_HUB
  if (parts.length > 1 && looksLikeHost(parts[0])) host = normalizeHost(parts.shift()!)
  if (parts.some(p => !p)) return null
  let repository = parts.join('/').toLowerCase()
  if (host === DOCKER_HUB && parts.length === 1) repository = `library/${repository}`
  return { host, repository, ...(tag ? { tag } : {}), ...(digest ? { digest } : {}) }
}

/** The repository as written in a pod spec on this registry (library/ dropped on Docker Hub). */
export function displayRepository(host: string, repository: string): string {
  return host === DOCKER_HUB && repository.startsWith('library/') ? repository.slice('library/'.length) : repository
}

import type * as https from 'node:https'
import { registryAgent, registryRequest, expectOk, parseJson, nextLink, RegistryError, type RegistryResponse } from './http'
import { OciSession, ociPages, basicAuth } from './oci'
import { trimTrailingSlashes } from './imageRef'
import { MAX_REPOSITORIES, MAX_TAGS, PAGE, type Listing, type RegistryConn, type RepoItem, type TagItem } from './types'

// One adapter per kind of registry: how to check the credentials, list the
// repositories (up to MAX_REPOSITORIES) and the tags of one (up to MAX_TAGS).

export interface RegistryAdapter {
  /** Throws a RegistryError when the registry cannot be reached or refuses the credentials. */
  check(): Promise<void>
  repositories(): Promise<Listing<RepoItem>>
  tags(ref: string): Promise<Listing<TagItem>>
}

const GITLAB_REF = /^\d+:\d+$/
const COMPONENT_CHARS = /^[a-z0-9._-]+$/
const ALNUM = /[a-z0-9]/

/**
 * A repository path of the OCI distribution spec: lowercase components
 * separated by slashes, each starting and ending with a letter or a digit.
 * Nothing else reaches a URL path: no empty component, no `..`, no query.
 */
export function validRepository(name: string): boolean {
  if (!name || name.length > 255) return false
  return name.split('/').every(c => COMPONENT_CHARS.test(c) && ALNUM.test(c[0]) && ALNUM.test(c.at(-1)!))
}

function requireRepository(name: string): string {
  if (!validRepository(name)) throw new RegistryError('invalid_url', 'invalid repository')
  return name
}

function trimBase(url: string): string {
  return trimTrailingSlashes(url)
}

/** Page-numbered listing: fetches pages until one is short, `more` says no, or `max` is reached. */
interface PageResult<T> {
  items: T[]
  more: boolean
  /** The registry refuses to page further (Docker Hub, anonymously, past 100 entries). */
  cut?: boolean
}

async function numberedPages<T>(max: number, fetchPage: (page: number) => Promise<PageResult<T>>): Promise<Listing<T>> {
  const out: T[] = []
  let more = true
  let cut = false
  let page = 0
  while (more && out.length < max) {
    page++
    const r = await fetchPage(page)
    out.push(...r.items)
    more = r.more && r.items.length > 0
    cut = !!r.cut
  }
  return { items: out.slice(0, max), truncated: out.length > max || more || cut }
}

async function getJson<T>(agent: https.Agent, url: string, headers: Record<string, string>, what: string): Promise<{ body: T; res: RegistryResponse }> {
  const res = expectOk(await registryRequest(agent, url, { headers: { Accept: 'application/json', ...headers } }), what)
  return { body: parseJson<T>(res, what), res }
}

// ── Generic OCI registry ────────────────────────────────────────────────────

function genericAdapter(conn: RegistryConn, agent: https.Agent): RegistryAdapter {
  const base = trimBase(new URL(conn.apiUrl).origin)
  const session = new OciSession(agent, base, conn.username, conn.secret)
  return {
    async check() {
      expectOk(await session.get('/v2/', ''), 'registry')
    },
    async repositories() {
      const r = await ociPages(session, `/v2/_catalog?n=${PAGE}`, 'registry:catalog:*', 'repositories', MAX_REPOSITORIES, base)
      return { items: r.items.map(name => ({ name, ref: name })), truncated: r.truncated }
    },
    async tags(ref) {
      const name = requireRepository(ref)
      const r = await ociPages(session, `/v2/${name}/tags/list?n=${PAGE}`, `repository:${name}:pull`, 'tags', MAX_TAGS, base)
      return { items: r.items.map(t => ({ name: t })), truncated: r.truncated }
    },
  }
}

// ── Harbor ──────────────────────────────────────────────────────────────────

interface HarborRepo { name: string; artifact_count?: number; update_time?: string }
interface HarborArtifact { digest?: string; size?: number; push_time?: string; tags?: { name: string; push_time?: string }[] | null }

function harborAdapter(conn: RegistryConn, agent: https.Agent): RegistryAdapter {
  const base = `${trimBase(conn.apiUrl)}/api/v2.0`
  const auth = basicAuth(conn.username, conn.secret)
  const headers: Record<string, string> = auth ? { Authorization: auth } : {}
  const repoPage = async (page: number) => {
    const { body, res } = await getJson<HarborRepo[]>(agent, `${base}/repositories?page=${page}&page_size=${PAGE}`, headers, 'repositories')
    const total = Number(res.headers['x-total-count'] ?? Number.NaN)
    const items = (body ?? []).map(r => ({ name: r.name, ref: r.name, tagCount: r.artifact_count, updatedAt: r.update_time }))
    return { items, more: Number.isFinite(total) ? page * PAGE < total : items.length === PAGE }
  }
  return {
    async check() {
      await repoPage(1)
    },
    repositories: () => numberedPages(MAX_REPOSITORIES, repoPage),
    async tags(ref) {
      const name = requireRepository(ref)
      const slash = name.indexOf('/')
      if (slash < 0) throw new RegistryError('invalid_url', 'invalid repository')
      const project = encodeURIComponent(name.slice(0, slash))
      const repo = encodeURIComponent(encodeURIComponent(name.slice(slash + 1)))
      return numberedPages(MAX_TAGS, async page => {
        const url = `${base}/projects/${project}/repositories/${repo}/artifacts?with_tag=true&page=${page}&page_size=${PAGE}`
        const { body } = await getJson<HarborArtifact[]>(agent, url, headers, 'artifacts')
        const artifacts = body ?? []
        const items: TagItem[] = artifacts.flatMap(a =>
          (a.tags ?? []).map(t => ({ name: t.name, digest: a.digest, size: a.size, updatedAt: t.push_time ?? a.push_time })),
        )
        return { items, more: artifacts.length === PAGE }
      })
    },
  }
}

// ── GitLab ──────────────────────────────────────────────────────────────────

interface GitlabRepo { id: number; project_id: number; path: string; location?: string; created_at?: string; tags_count?: number }

function gitlabAdapter(conn: RegistryConn, agent: https.Agent): RegistryAdapter {
  const base = `${trimBase(conn.apiUrl)}/api/v4`
  const headers: Record<string, string> = conn.secret ? { 'PRIVATE-TOKEN': conn.secret } : {}
  const ns = encodeURIComponent(conn.namespace ?? '')
  let scope: 'projects' | 'groups' | null = null
  const repoPage = async (page: number) => {
    const fetchScope = (s: 'projects' | 'groups') =>
      getJson<GitlabRepo[]>(agent, `${base}/${s}/${ns}/registry/repositories?per_page=${PAGE}&page=${page}&tags_count=true`, headers, 'repositories')
    let out: { body: GitlabRepo[]; res: RegistryResponse }
    if (scope) out = await fetchScope(scope)
    else {
      // The namespace is a project path or a group path: the project first.
      try {
        out = await fetchScope('projects')
        scope = 'projects'
      } catch (e) {
        if (!(e instanceof RegistryError) || e.code !== 'not_found') throw e
        out = await fetchScope('groups')
        scope = 'groups'
      }
    }
    const items = (out.body ?? []).map(r => ({ name: r.path.toLowerCase(), ref: `${r.project_id}:${r.id}`, tagCount: r.tags_count, updatedAt: r.created_at }))
    return { items, more: !!out.res.headers['x-next-page'] }
  }
  return {
    async check() {
      await repoPage(1)
    },
    repositories: () => numberedPages(MAX_REPOSITORIES, repoPage),
    async tags(ref) {
      if (!GITLAB_REF.test(ref)) throw new RegistryError('invalid_url', 'invalid repository')
      const [pid, rid] = ref.split(':')
      return numberedPages(MAX_TAGS, async page => {
        const url = `${base}/projects/${pid}/registry/repositories/${rid}/tags?per_page=${PAGE}&page=${page}`
        const { body, res } = await getJson<{ name: string }[]>(agent, url, headers, 'tags')
        return { items: (body ?? []).map(t => ({ name: t.name })), more: !!res.headers['x-next-page'] }
      })
    },
  }
}

// ── GitHub Container Registry ───────────────────────────────────────────────

interface GithubPackage { name: string; updated_at?: string }

function ghcrAdapter(conn: RegistryConn, agent: https.Agent): RegistryAdapter {
  const api = trimBase(conn.apiUrl)
  const owner = (conn.namespace ?? '').toLowerCase()
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(conn.secret ? { Authorization: `Bearer ${conn.secret}` } : {}),
  }
  const session = new OciSession(agent, `https://${conn.registryHost}`, conn.username, conn.secret)
  let scope: 'orgs' | 'users' | null = null
  const repoPage = async (page: number) => {
    const fetchScope = (s: 'orgs' | 'users') =>
      getJson<GithubPackage[]>(agent, `${api}/${s}/${encodeURIComponent(owner)}/packages?package_type=container&per_page=${PAGE}&page=${page}`, headers, 'packages')
    let out: { body: GithubPackage[]; res: RegistryResponse }
    if (scope) out = await fetchScope(scope)
    else {
      try {
        out = await fetchScope('orgs')
        scope = 'orgs'
      } catch (e) {
        if (!(e instanceof RegistryError) || e.code !== 'not_found') throw e
        out = await fetchScope('users')
        scope = 'users'
      }
    }
    const items = (out.body ?? []).map(p => {
      const name = `${owner}/${p.name.toLowerCase()}`
      return { name, ref: name, updatedAt: p.updated_at }
    })
    return { items, more: !!nextLink(out.res.headers['link'], api) }
  }
  return {
    async check() {
      await repoPage(1)
    },
    repositories: () => numberedPages(MAX_REPOSITORIES, repoPage),
    async tags(ref) {
      const name = requireRepository(ref)
      const base = `https://${conn.registryHost}`
      const r = await ociPages(session, `/v2/${name}/tags/list?n=${PAGE}`, `repository:${name}:pull`, 'tags', MAX_TAGS, base)
      return { items: r.items.map(t => ({ name: t })), truncated: r.truncated }
    },
  }
}

// ── Docker Hub ──────────────────────────────────────────────────────────────

interface HubPage<T> { next?: string | null; results?: T[] }
interface HubRepo { name: string; namespace?: string; last_updated?: string }
interface HubTag { name: string; digest?: string; full_size?: number; last_updated?: string }

function dockerhubAdapter(conn: RegistryConn, agent: https.Agent): RegistryAdapter {
  const api = trimBase(conn.apiUrl)
  const ns = (conn.namespace ?? '').toLowerCase()
  let bearer: Promise<Record<string, string>> | null = null
  const authHeaders = () => {
    if (!conn.username || !conn.secret) return Promise.resolve({})
    bearer ??= (async () => {
      const res = expectOk(
        await registryRequest(agent, `${api}/v2/auth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ identifier: conn.username, secret: conn.secret }),
        }),
        'login',
      )
      const tok = parseJson<{ access_token?: string }>(res, 'login').access_token
      if (!tok) throw new RegistryError('auth_failed', 'login: no token')
      return { Authorization: `Bearer ${tok}` }
    })()
    return bearer
  }
  // Anonymously, Docker Hub serves the first 100 entries of a list only.
  const anonymousCut = (e: unknown, page: number) => page > 1 && !conn.secret && e instanceof RegistryError && e.code === 'auth_failed'
  const repoPage = async (page: number): Promise<PageResult<RepoItem>> => {
    let body: HubPage<HubRepo>
    try {
      body = (await getJson<HubPage<HubRepo>>(agent, `${api}/v2/namespaces/${encodeURIComponent(ns)}/repositories?page_size=${PAGE}&page=${page}`, await authHeaders(), 'repositories')).body
    } catch (e) {
      if (anonymousCut(e, page)) return { items: [], more: false, cut: true }
      throw e
    }
    const items = (body.results ?? []).map(r => {
      const name = `${ns}/${r.name}`.toLowerCase()
      return { name, ref: name, updatedAt: r.last_updated }
    })
    return { items, more: !!body.next }
  }
  return {
    async check() {
      await repoPage(1)
    },
    repositories: () => numberedPages(MAX_REPOSITORIES, repoPage),
    async tags(ref) {
      const name = requireRepository(ref)
      const slash = name.indexOf('/')
      if (slash < 0) throw new RegistryError('invalid_url', 'invalid repository')
      const path = `${encodeURIComponent(name.slice(0, slash))}/repositories/${encodeURIComponent(name.slice(slash + 1))}`
      return numberedPages(MAX_TAGS, async page => {
        let body: HubPage<HubTag>
        try {
          body = (await getJson<HubPage<HubTag>>(agent, `${api}/v2/namespaces/${path}/tags?page_size=${PAGE}&page=${page}`, await authHeaders(), 'tags')).body
        } catch (e) {
          if (anonymousCut(e, page)) return { items: [], more: false, cut: true }
          throw e
        }
        const items = (body.results ?? []).map(t => ({ name: t.name, digest: t.digest, size: t.full_size, updatedAt: t.last_updated }))
        return { items, more: !!body.next }
      })
    },
  }
}

const FACTORIES = {
  generic: genericAdapter,
  harbor: harborAdapter,
  gitlab: gitlabAdapter,
  ghcr: ghcrAdapter,
  dockerhub: dockerhubAdapter,
} as const

/** `guard`: what the caller refuses on top of the SSRF policy (tenantInfraGuard). */
export function adapterFor(conn: RegistryConn, agent?: https.Agent, guard: { blockAlso?: (ip: string) => boolean } = {}): RegistryAdapter {
  const a = agent ?? registryAgent({ caDataPem: conn.caDataPem, insecure: conn.insecureSkipTlsVerify, blockAlso: guard.blockAlso })
  return FACTORIES[conn.kind](conn, a)
}

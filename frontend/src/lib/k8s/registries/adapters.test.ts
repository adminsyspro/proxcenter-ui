import { describe, it, expect, vi, beforeEach } from 'vitest'

type Res = { status: number; headers?: Record<string, string>; body?: unknown }
const calls: { url: string; headers: Record<string, string>; method?: string; body?: string }[] = []
let route: (url: string, headers: Record<string, string>) => Res

vi.mock('./http', async importOriginal => {
  const actual = await importOriginal<typeof import('./http')>()
  return {
    ...actual,
    registryAgent: () => ({}),
    registryRequest: async (_agent: unknown, url: string, req: { headers?: Record<string, string>; method?: string; body?: string } = {}) => {
      actual.httpsUrl(url)
      const headers = req.headers ?? {}
      calls.push({ url, headers, method: req.method, body: req.body })
      const r = route(url, headers)
      return { status: r.status, headers: r.headers ?? {}, text: r.body === undefined ? '' : JSON.stringify(r.body) }
    },
  }
})

import { adapterFor, validRepository } from './adapters'
import { RegistryError } from './http'

const json = (body: unknown, headers: Record<string, string> = {}): Res => ({ status: 200, body, headers })
const range = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i}`)

beforeEach(() => {
  calls.length = 0
})

async function failure(p: Promise<unknown>): Promise<RegistryError> {
  try {
    await p
  } catch (e) {
    return e as RegistryError
  }
  throw new Error('expected a failure')
}

describe('generic OCI registry', () => {
  const conn = { kind: 'generic' as const, apiUrl: 'https://reg.lab:5000', registryHost: 'reg.lab:5000', username: 'u', secret: 'p' }

  it('follows the Bearer challenge with Basic credentials on the realm, then pages the catalog by Link', async () => {
    route = (url, h) => {
      if (url.startsWith('https://auth.lab/token')) return h.Authorization === `Basic ${Buffer.from('u:p').toString('base64')}` ? json({ token: 'T' }) : { status: 401 }
      if (h.Authorization !== 'Bearer T') return { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://auth.lab/token",service="reg",scope="registry:catalog:*"' } }
      if (url.endsWith('/v2/_catalog?n=100')) return json({ repositories: ['a/b', 'c'] }, { link: '</v2/_catalog?last=c&n=100>; rel="next"' })
      if (url.endsWith('/v2/_catalog?last=c&n=100')) return json({ repositories: ['d'] })
      return { status: 404 }
    }
    const r = await adapterFor(conn).repositories()
    expect(r).toEqual({ items: [{ name: 'a/b', ref: 'a/b' }, { name: 'c', ref: 'c' }, { name: 'd', ref: 'd' }], truncated: false })
    const token = calls.find(c => c.url.startsWith('https://auth.lab/token'))!
    expect(new URL(token.url).searchParams.get('scope')).toBe('registry:catalog:*')
    expect(new URL(token.url).searchParams.get('service')).toBe('reg')
    // One token for the whole listing.
    expect(calls.filter(c => c.url.startsWith('https://auth.lab/token'))).toHaveLength(1)
  })

  it('answers a Basic challenge with the credentials, anonymous first', async () => {
    route = (_url, h) => (h.Authorization ? json({ tags: ['1', '2'] }) : { status: 401, headers: { 'www-authenticate': 'Basic realm="reg"' } })
    expect(await adapterFor(conn).tags('app')).toEqual({ items: [{ name: '1' }, { name: '2' }], truncated: false })
    expect(calls[0].headers.Authorization).toBeUndefined()
  })

  it('caps a listing and says so', async () => {
    let page = 0
    route = url => {
      if (url.includes('/tags/list')) {
        page++
        return json({ tags: range(100, `p${page}-`) }, { link: `</v2/app/tags/list?n=100&last=x${page}>; rel="next"` })
      }
      return { status: 404 }
    }
    const r = await adapterFor(conn).tags('app')
    expect(r.items).toHaveLength(500)
    expect(r.truncated).toBe(true)
    expect(page).toBe(5)
  })

  it('a refused check is auth_failed, a missing repository is refused before any call', async () => {
    route = () => ({ status: 403 })
    expect((await failure(adapterFor(conn).check())).code).toBe('auth_failed')
    expect((await failure(adapterFor(conn).tags('../etc'))).code).toBe('invalid_url')
    expect(calls).toHaveLength(1)
  })
})

describe('Harbor', () => {
  const conn = { kind: 'harbor' as const, apiUrl: 'https://harbor.lab/', registryHost: 'harbor.lab', username: 'robot$ci', secret: 's' }

  it('lists repositories by page with Basic auth and stops at the total', async () => {
    route = (url, h) => {
      expect(h.Authorization).toBe(`Basic ${Buffer.from('robot$ci:s').toString('base64')}`)
      const page = Number(new URL(url).searchParams.get('page'))
      const items = page === 1 ? range(100, 'proj/a') : range(20, 'proj/b')
      return json(items.map(name => ({ name, artifact_count: 2, update_time: '2026-11-01T00:00:00Z' })), { 'x-total-count': '120' })
    }
    const r = await adapterFor(conn).repositories()
    expect(r.items).toHaveLength(120)
    expect(r.items[0]).toEqual({ name: 'proj/a0', ref: 'proj/a0', tagCount: 2, updatedAt: '2026-11-01T00:00:00Z' })
    expect(r.truncated).toBe(false)
    expect(calls[0].url).toBe('https://harbor.lab/api/v2.0/repositories?page=1&page_size=100')
  })

  it('reads tags from the artifacts, the repository path encoded twice', async () => {
    route = () => json([{ digest: 'sha256:1', size: 10, push_time: 't0', tags: [{ name: 'v1', push_time: 't1' }, { name: 'latest' }] }, { digest: 'sha256:2', tags: null }])
    const r = await adapterFor(conn).tags('proj/team/web')
    expect(r.items).toEqual([
      { name: 'v1', digest: 'sha256:1', size: 10, updatedAt: 't1' },
      { name: 'latest', digest: 'sha256:1', size: 10, updatedAt: 't0' },
    ])
    expect(calls[0].url).toContain('/projects/proj/repositories/team%252Fweb/artifacts?with_tag=true')
  })
})

describe('GitLab', () => {
  const conn = { kind: 'gitlab' as const, apiUrl: 'https://gitlab.lab', registryHost: 'registry.gitlab.lab', namespace: 'grp', secret: 'glpat' }

  it('tries the path as a project, then as a group, and keeps the ids for the tags', async () => {
    route = url => {
      if (url.includes('/projects/grp/')) return { status: 404 }
      if (url.includes('/groups/grp/')) return json([{ id: 7, project_id: 3, path: 'grp/App', tags_count: 4, created_at: 't' }])
      if (url.includes('/projects/3/registry/repositories/7/tags')) return json([{ name: 'v1' }], { 'x-next-page': '' })
      return { status: 500 }
    }
    const a = adapterFor(conn)
    const repos = await a.repositories()
    expect(repos.items).toEqual([{ name: 'grp/app', ref: '3:7', tagCount: 4, updatedAt: 't' }])
    expect(calls.every(c => c.headers['PRIVATE-TOKEN'] === 'glpat')).toBe(true)
    expect(await a.tags('3:7')).toEqual({ items: [{ name: 'v1' }], truncated: false })
    expect((await failure(a.tags('3/7'))).code).toBe('invalid_url')
  })

  it('a project path stays a project', async () => {
    route = url => (url.includes('/projects/grp/') ? json([], {}) : { status: 500 })
    expect((await adapterFor(conn).repositories()).items).toEqual([])
    expect(calls.some(c => c.url.includes('/groups/'))).toBe(false)
  })
})

describe('GHCR', () => {
  const conn = { kind: 'ghcr' as const, apiUrl: 'https://api.github.com', registryHost: 'ghcr.io', namespace: 'Acme', username: 'bot', secret: 'ghp' }

  it('lists the packages of a user when the owner is not an organisation', async () => {
    route = (url, h) => {
      expect(h.Authorization).toBe('Bearer ghp')
      if (url.includes('/orgs/')) return { status: 404 }
      return json([{ name: 'Web', updated_at: 't' }])
    }
    expect((await adapterFor(conn).repositories()).items).toEqual([{ name: 'acme/web', ref: 'acme/web', updatedAt: 't' }])
  })

  it('reads tags from the registry with a token for the repository', async () => {
    route = (url, h) => {
      if (url.startsWith('https://ghcr.io/token')) return json({ token: 'R' })
      if (h.Authorization === 'Bearer R') return json({ tags: ['1.0'] })
      return { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:acme/web:pull"' } }
    }
    expect((await adapterFor(conn).tags('acme/web')).items).toEqual([{ name: '1.0' }])
  })
})

describe('Docker Hub', () => {
  const conn = { kind: 'dockerhub' as const, apiUrl: 'https://hub.docker.com', registryHost: 'docker.io', namespace: 'bitnami' }

  it('anonymously, stops at the first 100 entries and marks the list truncated', async () => {
    route = url => {
      const page = Number(new URL(url).searchParams.get('page'))
      if (page > 1) return { status: 403 }
      return json({ next: 'more', results: range(100, 'r').map(name => ({ name, last_updated: 't' })) })
    }
    const r = await adapterFor(conn).repositories()
    expect(r.items).toHaveLength(100)
    expect(r.items[0]).toEqual({ name: 'bitnami/r0', ref: 'bitnami/r0', updatedAt: 't' })
    expect(r.truncated).toBe(true)
  })

  it('logs in once with the credentials and reads tags with the token', async () => {
    route = (url, h) => {
      if (url.endsWith('/v2/auth/token')) return json({ access_token: 'H' })
      expect(h.Authorization).toBe('Bearer H')
      return json({ next: null, results: [{ name: 'latest', digest: 'sha256:a', full_size: 5, last_updated: 't' }] })
    }
    const a = adapterFor({ ...conn, username: 'me', secret: 'pat' })
    expect((await a.tags('bitnami/redis')).items).toEqual([{ name: 'latest', digest: 'sha256:a', size: 5, updatedAt: 't' }])
    await a.repositories()
    const logins = calls.filter(c => c.url.endsWith('/v2/auth/token'))
    expect(logins).toHaveLength(1)
    expect(JSON.parse(logins[0].body!)).toEqual({ identifier: 'me', secret: 'pat' })
    expect(calls[1].url).toBe('https://hub.docker.com/v2/namespaces/bitnami/repositories/redis/tags?page_size=100&page=1')
  })

  it('with credentials, a refused page is an error, not a cut', async () => {
    route = url => (url.endsWith('/v2/auth/token') ? json({ access_token: 'H' }) : { status: 401 })
    expect((await failure(adapterFor({ ...conn, username: 'me', secret: 'pat' }).repositories())).code).toBe('auth_failed')
  })
})

describe('validRepository', () => {
  it.each([['library/nginx', true], ['a/b-c/d_e.f', true], ['A/b', false], ['a//b', false], ['a/../b', false], ['-a', false]])('%s', (name, ok) => {
    expect(validRepository(name)).toBe(ok)
  })
})

import fs from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { AUTHZ_GUARDS, BROKER_ROUTE_REASON, ROUTES_WITHOUT_PERMISSION_CHECK } from './routeAuthz'

// Every API route has a permission check within reach, or says why it needs
// none (see routeAuthz.ts for what "within reach" means and does not mean).

const SRC = path.join(process.cwd(), 'src')
const API_DIR = path.join(SRC, 'app/api')
// Where the guards are defined: importing a permission constant from there is
// not a check.
const GUARD_DEFINITIONS = path.join(SRC, 'lib/rbac') + path.sep

const names = AUTHZ_GUARDS.join('|')
const GUARD_CALL = new RegExp(String.raw`(?<![.\w])(?:${names})\s*\(`)
const GUARD_DEFINITION = new RegExp(String.raw`\b(?:function|const)\s+(?:${names})\b`, 'g')
// Value imports and re-exports of a local module ("@/..." or relative).
const LOCAL_MODULE = /(?:import\s+(?!type\b)[^;]*?|export\s+(?!type\b)[^;]*?)from\s+['"]((?:@\/|\.)[^'"]+)['"]/g

function routeFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) routeFiles(full, out)
    else if (entry.name === 'route.ts') out.push(full)
  }
  return out
}

function resolveModule(specifier: string, from: string): string | null {
  const base = specifier.startsWith('@/') ? path.join(SRC, specifier.slice(2)) : path.resolve(path.dirname(from), specifier)
  for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

/** Source of every non-test TypeScript file under a directory. */
function libSources(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) libSources(full, out)
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(fs.readFileSync(full, 'utf8'))
  }
  return out
}

const callCache = new Map<string, boolean>()

/** True when the file calls a guard; defining one does not count. */
function callsGuard(file: string): boolean {
  let known = callCache.get(file)
  if (known === undefined) {
    known = GUARD_CALL.test(fs.readFileSync(file, 'utf8').replace(GUARD_DEFINITION, ''))
    callCache.set(file, known)
  }
  return known
}

function hasCheckWithinReach(file: string): boolean {
  if (callsGuard(file)) return true
  const source = fs.readFileSync(file, 'utf8')
  for (const match of source.matchAll(LOCAL_MODULE)) {
    const target = resolveModule(match[1], file)
    if (target && !target.startsWith(GUARD_DEFINITIONS) && callsGuard(target)) return true
  }
  return false
}

// The /broker/v1 routes act for a portal user: no ProxCenter session exists in
// their calls, so a permission check they reach on the way (getConnectionById
// lets a sessionless call through) proves nothing. They are classified by
// requireBrokerCall instead (see "broker routes" below), never by reach.
const BROKER_PREFIX = 'broker/'
const isBrokerRoute = (route: string) => route.startsWith(BROKER_PREFIX)

const routes = routeFiles(API_DIR).map(file => {
  const route = path.relative(API_DIR, path.dirname(file)).split(path.sep).join('/')
  return { route, file, covered: isBrokerRoute(route) ? false : hasCheckWithinReach(file) }
})

const HTTP_METHOD = '(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)'

/** Index just past the bracket that closes the one at `open`. */
function closing(source: string, open: number, left: string, right: string): number {
  let depth = 0
  for (let i = open; i < source.length; i++) {
    if (source[i] === left) depth++
    else if (source[i] === right && --depth === 0) return i + 1
  }
  return -1
}

/**
 * The HTTP handlers a route file exports, with their body; a handler exported
 * in another form (const, re-export) is returned with a null body, which the
 * test refuses: a broker handler must be a function declared in the file.
 */
function exportedHandlers(source: string): Array<{ method: string; body: string | null }> {
  const found: Array<{ method: string; body: string | null }> = []
  for (const m of source.matchAll(new RegExp(String.raw`^export\s+(?:async\s+)?function\s+${HTTP_METHOD}\s*\(`, 'gm'))) {
    const params = (m.index ?? 0) + m[0].length - 1
    const afterParams = closing(source, params, '(', ')')
    const open = afterParams < 0 ? -1 : source.indexOf('{', afterParams)
    const end = open < 0 ? -1 : closing(source, open, '{', '}')
    found.push({ method: m[1], body: end < 0 ? null : source.slice(open, end) })
  }
  for (const m of source.matchAll(new RegExp(String.raw`^export\s+const\s+${HTTP_METHOD}\b`, 'gm'))) found.push({ method: m[1], body: null })
  for (const m of source.matchAll(new RegExp(String.raw`^export\s*\{[^}]*\bas\s+${HTTP_METHOD}\b`, 'gm'))) found.push({ method: m[1], body: null })
  return found
}

const BROKER_GUARD_CALL = /\brequireBrokerCall\s*\(/

describe('authorization coverage of the API routes', () => {
  it('finds the route tree', () => {
    expect(routes.length).toBeGreaterThan(600)
  })

  it('has a permission check within reach of every route, unless the route is listed with its reason', () => {
    const unchecked = routes.filter(r => !r.covered && !(r.route in ROUTES_WITHOUT_PERMISSION_CHECK)).map(r => r.route)

    expect(unchecked).toEqual([])
  })

  it('lists only existing routes that still have no permission check within reach', () => {
    const byRoute = new Map(routes.map(r => [r.route, r.covered]))
    const stale = Object.keys(ROUTES_WITHOUT_PERMISSION_CHECK).filter(route => byRoute.get(route) !== false)

    expect(stale).toEqual([])
  })

  it('gives a reason for every listed route', () => {
    for (const reason of Object.values(ROUTES_WITHOUT_PERMISSION_CHECK)) expect(reason.trim().length).toBeGreaterThan(10)
  })

  it('names guards that exist', () => {
    const defined = (name: string) => new RegExp(String.raw`\b(?:function|const)\s+${name}\b`)
    const sources = libSources(path.join(SRC, 'lib'))
    const missing = AUTHZ_GUARDS.filter(name => !sources.some(s => defined(name).test(s)))

    expect(missing).toEqual([])
  })
})

describe('broker routes (roadmap#285): every handler goes through requireBrokerCall', () => {
  const broker = routes.filter(r => isBrokerRoute(r.route))

  it('finds the broker routes', () => {
    expect(broker.length).toBeGreaterThanOrEqual(7)
  })

  it('lists every broker route with the broker reason', () => {
    expect(broker.filter(r => ROUTES_WITHOUT_PERMISSION_CHECK[r.route] !== BROKER_ROUTE_REASON).map(r => r.route)).toEqual([])
    const listed = Object.entries(ROUTES_WITHOUT_PERMISSION_CHECK).filter(([, reason]) => reason === BROKER_ROUTE_REASON).map(([route]) => route)
    expect(listed.filter(route => !isBrokerRoute(route))).toEqual([])
  })

  it('calls requireBrokerCall in each exported handler', () => {
    const missing = broker.flatMap(r => {
      const handlers = exportedHandlers(fs.readFileSync(r.file, 'utf8'))
      if (handlers.length === 0) return [`${r.route}: no handler found`]
      return handlers.filter(h => h.body === null || !BROKER_GUARD_CALL.test(h.body)).map(h => `${h.method} ${r.route}`)
    })
    expect(missing).toEqual([])
  })

  it('reads a handler body, nested braces included', () => {
    const src = [
      'export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {',
      '  const x = { a: { b: 1 } }',
      '  return f(`${x}`)',
      '}',
      'export async function GET(req: Request) {',
      '  const res = await requireBrokerCall(req, { user: true })',
      '}',
      'export const PUT = handler',
    ].join('\n')
    const handlers = exportedHandlers(src)
    expect(handlers.map(h => h.method)).toEqual(['POST', 'GET', 'PUT'])
    expect(BROKER_GUARD_CALL.test(handlers[0].body ?? '')).toBe(false)
    expect(BROKER_GUARD_CALL.test(handlers[1].body ?? '')).toBe(true)
    expect(handlers[2].body).toBeNull()
  })
})

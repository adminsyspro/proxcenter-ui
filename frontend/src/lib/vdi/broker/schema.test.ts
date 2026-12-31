/**
 * roadmap#285, lot 1a: broker-v1.schema.json is generated from schemas.ts by
 * scripts/gen-broker-schema.ts and committed; it must say what the portal's
 * contract (proxcenter-vdi, contract/broker-v1.schema.json) says for every
 * route ProxCenter serves.
 */
import fs from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { buildBrokerSchema } from '../../../../scripts/gen-broker-schema'

import * as schemas from './schemas'

const COMMITTED = path.join(process.cwd(), 'src/lib/vdi/broker/broker-v1.schema.json')
const CONTRACT = process.env.PXC_VDI_CONTRACT ?? '/opt/projects/proxcenter-vdi/contract/broker-v1.schema.json'
const committed = JSON.parse(fs.readFileSync(COMMITTED, 'utf8'))

/** Routes of this contract: 7b added preferences and sessions, applications lot 1 the sessions a portal relays (rdp), lot 2 the published applications. */
const SERVED = [
  'GET /broker/v1/status',
  'POST /broker/v1/me/resolve',
  'POST /broker/v1/me/signout',
  'GET /broker/v1/me/desktops',
  'POST /broker/v1/me/pools/{poolId}/connect',
  'POST /broker/v1/me/desktops/{desktopId}/power',
  'POST /broker/v1/audit',
  'GET /broker/v1/me/preferences',
  'PUT /broker/v1/me/preferences',
  'GET /broker/v1/me/sessions',
  'POST /broker/v1/me/sessions/{sessionId}/disconnect',
  'POST /broker/v1/me/sessions/{sessionId}/heartbeat',
  'POST /broker/v1/me/sessions/{sessionId}/end',
  'POST /broker/v1/me/sessions/{sessionId}/credentials',
  'GET /broker/v1/me/apps',
  'POST /broker/v1/me/app-pools/{poolId}/connect',
  'POST /broker/v1/me/sessions/{sessionId}/launch',
  'any error',
]

type Json = any

/**
 * The meaning of a JSON Schema, without its wording: refs inlined, docs and
 * defaults dropped, `type: [x, 'null']` and oneOf written as anyOf, the type
 * of an enum or const dropped, zod's integer bounds dropped, '\/' in a
 * pattern read as '/'.
 */
function normalize(node: Json, doc: Json, seen: string[] = []): Json {
  if (Array.isArray(node)) return node.map(n => normalize(n, doc, seen))
  if (!node || typeof node !== 'object') return node
  if (typeof node.$ref === 'string') {
    const name = node.$ref.replace('#/$defs/', '')
    if (seen.includes(name)) return { $ref: name }
    return normalize(doc.$defs[name], doc, [...seen, name])
  }
  const out: Json = {}
  for (const [k, v] of Object.entries(node)) {
    if (['description', 'examples', 'default', '$schema', '$id', 'title'].includes(k)) continue
    if ((k === 'maximum' && v === Number.MAX_SAFE_INTEGER) || (k === 'minimum' && v === Number.MIN_SAFE_INTEGER)) continue
    // RegExp#source escapes '/', which means the same in a JSON Schema pattern.
    out[k] = k === 'pattern' && typeof v === 'string' ? v.replaceAll('\\/', '/') : normalize(v, doc, seen)
  }
  if ('enum' in out || 'const' in out) delete out.type
  if (Array.isArray(out.type) && out.type.includes('null') && out.type.length === 2) {
    const { type, ...rest } = out
    return { anyOf: sortUnion([{ ...rest, type: type.find((t: string) => t !== 'null') }, { type: 'null' }]) }
  }
  if (out.oneOf) {
    out.anyOf = out.oneOf
    delete out.oneOf
  }
  if (out.anyOf) out.anyOf = sortUnion(out.anyOf)
  if (Array.isArray(out.required)) out.required = [...out.required].sort()
  if (out.allOf?.length === 1) return out.allOf[0]
  return out
}
const canonical = (v: Json): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
    : v && typeof v === 'object' ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
      : JSON.stringify(v)
const sortUnion = (xs: Json[]) => [...xs].sort((a, b) => canonical(a).localeCompare(canonical(b)))

/**
 * Where ProxCenter knowingly differs from the contract, by message and path:
 * it accepts more than a conforming portal sends (start optional, as the
 * plan's brief says; more than 500 groups or duplicates, trimmed to 500), and
 * it trims what it stores.
 */
function knownDifferences(def: string, ours: Json, theirs: Json): [Json, Json] {
  const a = structuredClone(ours)
  const b = structuredClone(theirs)
  if (def === 'ConnectRequest') b.required = b.required.filter((k: string) => k !== 'start')
  if (def === 'ResolveRequest') {
    delete b.properties.groups.maxItems
    delete b.properties.groups.uniqueItems
  }
  return [a, b]
}

describe('broker-v1.schema.json', () => {
  it('is the output of gen-broker-schema.ts (regenerate and commit it)', () => {
    const generated = buildBrokerSchema(schemas)
    expect(committed).toEqual(generated)
    expect(fs.readFileSync(COMMITTED, 'utf8')).toBe(`${JSON.stringify(generated, null, 2)}\n`)
  })

  it('lists the routes of this contract, relayed sessions and RDP included', () => {
    expect(Object.keys(committed['x-routes'])).toEqual(SERVED)
    for (const def of ['RdpTicketData', 'EndRequest', 'CredentialsResponse']) expect(committed.$defs[def], def).toBeDefined()
    expect(committed.$defs.Protocol.enum).toEqual(['rdp'])
    expect(committed.$defs.ConsoleTicketData).toBeUndefined()
  })

  it('names the very routes ProxCenter has: a call to any other one, the previews included, is a 404', () => {
    const root = path.join(process.cwd(), 'src/app/api/broker/v1')
    const dirs = (fs.readdirSync(root, { recursive: true }) as string[]).filter(f => path.basename(f) === 'route.ts').map(f => path.dirname(f))
    const served = SERVED.filter(r => r !== 'any error').map(r => r.replace(/^\w+ \/broker\/v1\//, '').replaceAll('{', '[').replaceAll('}', ']'))
    expect(dirs.sort()).toEqual([...new Set(served)].sort())
  })

  it.skipIf(!fs.existsSync(CONTRACT))('says what the portal contract says for every message of these routes', () => {
    const contract = JSON.parse(fs.readFileSync(CONTRACT, 'utf8'))
    for (const route of SERVED) expect(committed['x-routes'][route], route).toEqual(contract['x-routes'][route])
    const defs = Object.keys(committed.$defs)
    expect(defs.length).toBeGreaterThan(15)
    for (const def of defs) {
      expect(contract.$defs[def], `contract has ${def}`).toBeDefined()
      const [ours, theirs] = knownDifferences(def, normalize(committed.$defs[def], committed), normalize(contract.$defs[def], contract))
      expect(ours, def).toEqual(theirs)
    }
  })

  it.skipIf(!fs.existsSync(CONTRACT))('answers network and realm refusals the portal contract names', () => {
    const known = JSON.parse(fs.readFileSync(CONTRACT, 'utf8')).$defs.ErrorCode.description
    for (const code of ['pool_networks_missing', 'address_not_in_pool_networks', 'realm_not_served', 'portal_sources_missing']) {
      expect(known).toMatch(new RegExp(`\\b${code}\\b`))
    }
  })

  it('names the codes an rdp connect and its credentials answer', () => {
    const known = committed.$defs.ErrorCode.description
    for (const code of ['desktop_starting', 'desktop_not_prepared', 'pool_networks_missing', 'address_not_in_pool_networks', 'credentials_used', 'windows_account_failed']) {
      expect(known).toMatch(new RegExp(`\\b${code}\\b`))
    }
  })
})

describe('one protocol', () => {
  const card = { poolId: 'p1', poolName: 'sales', os: { type: 'windows', name: null }, desktop: null, available: 0 }

  it('lists a pool that cannot be opened with no protocol, and no other one than rdp', () => {
    const ok = (protocols: unknown) => schemas.DesktopCard.safeParse({ ...card, protocols }).success
    expect([ok([]), ok(['rdp']), ok(['novnc']), ok(['rdp', 'spice'])]).toEqual([true, true, false, false])
  })

  it('connects over rdp only', () => {
    const ok = (protocol: string) => schemas.ConnectRequest.safeParse({ protocol }).success
    expect([ok('rdp'), ok('novnc'), ok('spice')]).toEqual([true, false, false])
  })

  it('says nothing any more of the consoles and the previews ProxCenter relayed', () => {
    expect(JSON.stringify(committed)).not.toMatch(/novnc|spice|wsPath|websocket|\/ws\/|screenshot|defaultProtocol|protocol_not_allowed/i)
  })

  it('says why a desktop is not opened, and that it is not powered on either', () => {
    expect(committed.$defs.DesktopCard.properties.protocols.description).toMatch(/^Empty: the caller cannot open it\./)
    expect(committed.$defs.PowerRequest.description).toMatch(/\bdesktop_not_prepared\b/)
  })
})

describe('rdp messages', () => {
  const account = { username: 'alice', password: 'secret' }

  it('hands out credentials of a kind the portal knows, never without one', () => {
    expect(schemas.CredentialsResponse.safeParse({ data: { kind: 'managed', ...account } }).success).toBe(true)
    expect(schemas.CredentialsResponse.safeParse({ data: account }).success).toBe(false)
    expect(schemas.CredentialsResponse.safeParse({ data: { kind: 'domain', ...account } }).success).toBe(false)
  })

  it('takes a keyboard layout from the list, null or nothing for automatic', () => {
    const prefs = { version: 1, favorites: [], view: 'tiles', theme: 'dark', locale: null }
    for (const keyboardLayout of ['en-us', 'en-gb', 'fr-fr', 'fr-be', 'fr-ch', 'de-de', 'de-ch', 'es-es', 'ko-kr', 'zh-cn', null, undefined]) {
      expect(schemas.Preferences.safeParse({ ...prefs, keyboardLayout }).success, String(keyboardLayout)).toBe(true)
    }
    expect(schemas.Preferences.safeParse({ ...prefs, keyboardLayout: 'it-it' }).success).toBe(false)
  })
})

describe('messages of published applications', () => {
  const app = { id: 'a1', name: 'Calc', poolId: 'p1', poolName: 'Office', icon: null, program: 'calc.exe', identity: null, ready: true }
  const ticket = {
    protocol: 'rdp', vdiSessionId: 's1', host: '10.0.0.5', port: 3389, certFingerprint: `sha256:${'ab:'.repeat(31)}ab`, expiresAt: 1,
    desktop: { id: 'd1', name: 'Office' }, app: null, remoteApp: null, idleMinutes: null,
    redirections: { clipboardToDesktop: true, clipboardFromDesktop: true, filesToDesktop: true, filesFromDesktop: true, printing: true },
    watermark: null,
  }

  it('lists a program by its file name, never by its path', () => {
    const ok = (over: object) => schemas.AppsResponse.safeParse({ data: [{ ...app, ...over }] }).success
    expect([ok({}), ok({ icon: 'iVBORw0KGgo=', identity: 'Corp.Calc' })]).toEqual([true, true])
    for (const program of ['', 'C:\\calc.exe', '..\\calc.exe', 'a/calc.exe', 'C:calc.exe']) expect(ok({ program }), program).toBe(false)
    expect(ok({ icon: 'data:image/png;base64,iVBORw0KGgo=' })).toBe(false)
    expect(ok({ path: 'C:\\calc.exe' })).toBe(false)
  })

  it('opens an application, or resumes without one, and takes over unless told not to', () => {
    const parse = (body: object) => schemas.AppConnectRequest.safeParse(body)
    expect(parse({}).data).toEqual({ takeover: true, passwordFor: null, enforces: [] })
    expect(parse({ appId: 'a1', takeover: false, replaces: 's1', passwordFor: 'corp.example.com' }).success).toBe(true)
    for (const body of [{ appId: null }, { appId: '../x' }, { protocol: 'rdp' }, { start: true }]) expect(parse(body).success, JSON.stringify(body)).toBe(false)
  })

  it('has a ticket without a program, to resume, and says that it is no full desktop', () => {
    const ok = (over: object) => schemas.RdpTicketData.safeParse({ ...ticket, ...over }).success
    expect(ok({})).toBe(true)
    expect(ok({ remoteApp: { program: null, args: null, dir: null } })).toBe(true)
    expect(ok({ remoteApp: { program: '||pxc-000000000001', args: null, dir: null }, app: { id: 'a1', name: 'Calc' } })).toBe(true)
    expect(ok({ remoteApp: { args: null, dir: null } })).toBe(false)
    expect(committed.$defs.RdpTicketData.description).toMatch(/program is null only together with app: null/)
    expect(committed.$defs.RdpTicketData.description).toMatch(/never opens it as a full desktop/)
  })

  it('tells the applications of a session, for one on a server only', () => {
    const session = { id: 's1', desktopId: 'd1', desktopName: 'Office', poolId: 'p1', poolName: 'Office', protocol: 'rdp', startedAt: 1, clientIp: '' }
    const ok = (over: object) => schemas.SessionInfo.safeParse({ ...session, ...over }).success
    expect([ok({}), ok({ apps: [] }), ok({ apps: ['Calc'] }), ok({ apps: Array(21).fill('Calc') }), ok({ apps: null })]).toEqual([true, true, true, false, false])
  })

  it('names the codes of an opening', () => {
    for (const code of ['apps_full', 'apps_unavailable', 'app_not_ready', 'signed_out']) expect(committed.$defs.ErrorCode.description).toMatch(new RegExp(`\\b${code}\\b`))
  })
})

describe('domain messages', () => {
  const domain = { kind: 'domain', username: 'jdoe', domain: 'corp.example.com', netbios: 'CORP' }
  const credentials = (data: unknown) => schemas.CredentialsResponse.safeParse({ data }).success

  it('hands out a domain account without any password', () => {
    expect(credentials(domain)).toBe(true)
    expect(credentials({ ...domain, password: 'secret' })).toBe(false)
    for (const key of ['username', 'domain', 'netbios'] as const) {
      expect(credentials({ ...domain, [key]: undefined }), key).toBe(false)
    }
    expect(credentials({ ...domain, username: '' })).toBe(false)
    expect(credentials({ ...domain, username: 'a'.repeat(20) })).toBe(true)
    expect(credentials({ ...domain, username: 'a'.repeat(21) })).toBe(false)
    expect(credentials({ ...domain, netbios: '' })).toBe(false)
    expect(credentials({ ...domain, netbios: 'A'.repeat(16) })).toBe(false)
    expect(credentials({ ...domain, domain: 'corp example' })).toBe(false)
    expect(credentials({ kind: 'managed', username: 'alice', password: 'secret', domain: 'corp.example.com' })).toBe(false)
  })

  it('takes the domain the portal holds a password for, null when it says nothing', () => {
    const parse = (extra: object) => schemas.ConnectRequest.safeParse({ protocol: 'rdp', ...extra })
    expect(parse({}).data?.passwordFor).toBeNull()
    expect(parse({ passwordFor: null }).data?.passwordFor).toBeNull()
    for (const passwordFor of ['corp.example.com', 'CORP.EXAMPLE.COM', 'lab', 'ad-1.lan']) {
      expect(parse({ passwordFor }).data?.passwordFor, passwordFor).toBe(passwordFor)
    }
    for (const passwordFor of ['', 'corp example', '.corp', 'corp.', 'a..b', '-a.lan', 'corp\\jdoe', 'a'.repeat(64), `${'a.'.repeat(127)}a`, 1]) {
      expect(parse({ passwordFor }).success, String(passwordFor)).toBe(false)
    }
  })

  it('names the account only when its password is asked for', () => {
    const account = { username: 'jdoe', domain: 'corp.example.com' }
    const ok = (body: unknown) => schemas.ErrorBody.safeParse(body).success
    expect(ok({ error: 'windows_password_required', account })).toBe(true)
    expect(ok({ error: 'windows_password_required' })).toBe(true)
    expect(ok({ error: 'not_found', account })).toBe(false)
    expect(ok({ error: 'windows_password_required', account: { username: 'jdoe' } })).toBe(false)
    expect(ok({ error: 'windows_password_required', account: { ...account, password: 'secret' } })).toBe(false)
    expect(ok({ error: 'windows_password_required', account, detail: 'x' })).toBe(false)
  })

  it('says in the contract that the account goes with that code only', () => {
    expect(committed.$defs.ErrorBody.dependentSchemas).toEqual({ account: { properties: { error: { const: 'windows_password_required' } } } })
  })

  it('names the codes a domain desktop answers', () => {
    const known = committed.$defs.ErrorCode.description
    for (const code of ['windows_password_required', 'windows_account_not_found', 'windows_account_disabled', 'windows_account_local_twin', 'windows_domain_unreachable', 'domain_unavailable']) {
      expect(known).toMatch(new RegExp(`\\b${code}\\b`))
    }
  })
})
